'use strict';

// The only module that talks to SharePoint. fetch and sleep are injected so
// the retry and throttling behaviour can be driven directly in tests.
//
// Requests target the same origin as the page the content script runs in, so
// they are ordinary same-origin requests carrying the user's session cookie —
// no service worker proxy and no extra host permissions are involved.
(function (SPL) {
  const MAX_ATTEMPTS = 3;
  const BACKOFF_MS = [1000, 4000];
  // SharePoint occasionally returns a multi-hour Retry-After. Honouring that
  // literally freezes the panel for the whole wait; a minute is long enough to
  // clear ordinary throttling without stranding the user.
  const MAX_RETRY_AFTER_MS = 60_000;
  const DEFAULT_DIGEST_TIMEOUT_SECONDS = 1800;
  const DIGEST_RENEW_EARLY_SECONDS = 60;

  class ApiError extends Error {
    constructor(kind, message) {
      super(message);
      this.name = 'ApiError';
      this.kind = kind;
    }
  }

  SPL.api = {
    ApiError,

    create({ fetch, origin, webUrl, listUrl, sleep }) {
      const web = `${origin}${webUrl === '/' ? '' : webUrl}`;
      const listParam = `?@listUrl='${encodeURIComponent(listUrl)}'`;

      let digest = null;
      let digestExpiresAt = 0;

      async function formDigest() {
        if (digest && Date.now() < digestExpiresAt) return digest;

        const response = await send(`${web}/_api/contextinfo`, {
          method: 'POST',
          headers: { Accept: 'application/json;odata=nometadata' },
          credentials: 'same-origin',
        });
        const body = await response.json();

        if (!body || !body.FormDigestValue) {
          throw new ApiError('failed', 'SharePoint did not return a form digest.');
        }

        digest = body.FormDigestValue;
        digestExpiresAt = Date.now() + digestTtlMs(body.FormDigestTimeoutSeconds);

        return digest;
      }

      // One request, with retry for throttling and transient network failure.
      async function send(url, init) {
        let lastNetworkError = null;

        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
          let response;

          try {
            response = await fetch(url, init);
          } catch (error) {
            lastNetworkError = error;

            if (attempt < MAX_ATTEMPTS - 1) await sleep(BACKOFF_MS[attempt]);

            continue;
          }

          if (response.ok) return response;

          if (response.status === 429 || response.status === 503) {
            if (attempt === MAX_ATTEMPTS - 1) break;

            await sleep(retryDelay(response, attempt));

            continue;
          }

          throw await failure(response);
        }

        throw new ApiError(
          'network',
          lastNetworkError ? lastNetworkError.message : 'SharePoint is not responding.'
        );
      }

      return {
        async listInfo() {
          const response = await send(
            `${web}/_api/web/GetList(@listUrl)${listParam}&$select=Id,ItemCount,BaseType`,
            {
              method: 'GET',
              headers: { Accept: 'application/json;odata=nometadata' },
              credentials: 'same-origin',
            }
          );
          const body = await response.json();

          return {
            id: body.Id,
            itemCount: body.ItemCount,
            // BaseType 1 is a document library; 0 is a generic list.
            isLibrary: body.BaseType === 1,
          };
        },

        async listPage({ viewId, folderUrl, paging, pageSize, datesInUtc, withSchema }) {
          const parameters = {};

          if (viewId) parameters.ViewId = viewId;
          if (datesInUtc !== undefined) parameters.DatesInUtc = datesInUtc;
          if (pageSize) parameters.RowLimit = pageSize;
          if (folderUrl) parameters.FolderServerRelativeUrl = folderUrl;
          if (paging) parameters.Paging = paging;
          if (withSchema) parameters.RenderOptions = 4;

          const response = await send(
            `${web}/_api/web/GetList(@listUrl)/RenderListDataAsStream${listParam}`,
            {
              method: 'POST',
              headers: {
                Accept: 'application/json;odata=nometadata',
                'Content-Type': 'application/json;odata=nometadata',
                'X-RequestDigest': await formDigest(),
              },
              credentials: 'same-origin',
              body: JSON.stringify({ parameters }),
            }
          );
          const body = await response.json();
          const page = SPL.rows.fromResponse(body);

          // NextHref is observed behaviour, not documented. When a full page
          // arrives without it, fall back to last-ID paging only when that
          // continuation can actually advance: the page must be ID-ordered
          // and the last ID must move past the token we just used. A
          // Title-sorted view whose length is an exact multiple of the page
          // size would otherwise repeat the same rows forever.
          if (!page.nextPaging) {
            page.nextPaging = fallbackPaging(page.rows, paging, pageSize);
          }

          page.columns = withSchema ? SPL.rows.columns(body) : null;

          return page;
        },
      };
    },
  };

  // Cache a digest only for the server's remaining lifetime, renewing a
  // minute early. A floor above that lifetime would keep an expired digest
  // in play; when the server TTL is already inside the renew window, the
  // next request fetches a fresh digest instead.
  function digestTtlMs(timeoutSeconds) {
    const parsed = Number(timeoutSeconds);
    let serverSeconds = DEFAULT_DIGEST_TIMEOUT_SECONDS;

    if (Number.isFinite(parsed)) {
      serverSeconds = parsed > 0 ? parsed : 0;
    }

    const serverTtlMs = serverSeconds * 1000;
    const earlyMs = Math.max(serverTtlMs - DIGEST_RENEW_EARLY_SECONDS * 1000, 0);

    return Math.min(earlyMs, serverTtlMs);
  }

  function fallbackPaging(rows, paging, pageSize) {
    if (!pageSize || !rows || rows.length < pageSize) return null;

    const candidate = SPL.rows.pagingFromLastRow(rows);

    if (!candidate || candidate === paging) return null;
    if (!isIdOrderedPage(rows)) return null;

    const lastId = Number(rows[rows.length - 1].ID);
    const previousId = idFromPaging(paging);

    if (previousId !== null && !(lastId > previousId)) return null;

    return candidate;
  }

  function isIdOrderedPage(rows) {
    let previous = null;

    for (const row of rows) {
      const id = Number(row && row.ID);

      if (!Number.isFinite(id)) return false;
      if (previous !== null && id <= previous) return false;

      previous = id;
    }

    return rows.length > 0;
  }

  function idFromPaging(paging) {
    if (!paging) return null;

    const match = /(?:^|[?&])p_ID=([^&]*)/.exec(String(paging));

    if (!match) return null;

    const id = Number(decodeURIComponent(match[1]));

    return Number.isFinite(id) ? id : null;
  }

  function retryDelay(response, attempt) {
    const header = Number(response.headers.get('Retry-After'));
    const delay =
      Number.isFinite(header) && header > 0 ? header * 1000 : BACKOFF_MS[attempt];

    return Math.min(delay, MAX_RETRY_AFTER_MS);
  }

  async function failure(response) {
    const message = await errorMessage(response);

    if (response.status === 401) {
      return new ApiError('session-expired', 'Sign-in expired — reload the page.');
    }

    if (response.status === 403) {
      return new ApiError('forbidden', 'You do not have permission to read this list.');
    }

    if (response.status === 404) {
      return new ApiError('not-found', 'That list could not be found.');
    }

    if (/list view threshold/i.test(message)) return new ApiError('threshold', message);

    return new ApiError('failed', message || `SharePoint returned ${response.status}.`);
  }

  async function errorMessage(response) {
    try {
      const body = await response.json();
      const error = body['odata.error'] || body.error;

      if (!error) return '';

      return typeof error.message === 'string' ? error.message : error.message.value || '';
    } catch {
      return '';
    }
  }
})((globalThis.SPL = globalThis.SPL || {}));
