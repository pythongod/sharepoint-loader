'use strict';

// Breadth-first folder walk. The API is injected rather than imported so the
// walk can be driven by a plain object in tests.
(function (SPL) {
  SPL.crawl = {
    // Resolves to { found, folders, stopped, truncated }. Rows reach the
    // caller through onPage, tagged with the folder they came from, so nothing
    // accumulates here.
    async run(options) {
      const {
        api,
        rootFolder,
        recursive = false,
        maxDepth = Infinity,
        maxFolders = Infinity,
        onPage,
        shouldStop = () => false,
      } = options;

      const queue = [{ folderUrl: rootFolder, depth: 1 }];
      const visited = new Set([rootFolder]);

      let found = 0;
      let folders = 0;
      let stopped = false;
      let truncated = false;

      while (queue.length > 0) {
        if (shouldStop()) {
          stopped = true;
          break;
        }

        if (folders >= maxFolders) {
          truncated = true;
          break;
        }

        const { folderUrl, depth } = queue.shift();

        folders += 1;

        let paging = null;
        const seenPaging = new Set();
        const seenIds = new Set();

        do {
          const page = await api.listPage({ folderUrl, paging });
          const incoming = page.rows || [];
          const pageRows = unseenRows(incoming, seenIds);

          // A page that adds no new IDs means the continuation did not
          // advance. Stop rather than emit duplicates or loop.
          if (incoming.length > 0 && pageRows.length === 0) break;

          for (const row of pageRows) {
            row[SPL.rows.FOLDER_KEY] = folderUrl;

            if (!recursive || !SPL.rows.isFolder(row)) continue;

            const child = row.FileRef;

            if (!child || visited.has(child)) continue;

            if (depth >= maxDepth) {
              truncated = true;
              continue;
            }

            visited.add(child);
            queue.push({ folderUrl: child, depth: depth + 1 });
          }

          found += pageRows.length;

          onPage(pageRows, { folder: folderUrl, found });

          const next = page.nextPaging || null;

          // A repeated continuation token cannot make progress.
          if (!next || seenPaging.has(next)) {
            paging = null;
            break;
          }

          seenPaging.add(next);
          paging = next;

          if (shouldStop()) {
            stopped = true;
            break;
          }
        } while (paging);

        if (stopped) break;
      }

      if (queue.length > 0 && !stopped) truncated = true;

      return { found, folders, stopped, truncated };
    },
  };

  function unseenRows(pageRows, seenIds) {
    const fresh = [];

    for (const row of pageRows) {
      const id = row && row.ID;

      if (id !== undefined && id !== null && id !== '') {
        const key = String(id);

        if (seenIds.has(key)) continue;

        seenIds.add(key);
      }

      fresh.push(row);
    }

    return fresh;
  }
})((globalThis.SPL = globalThis.SPL || {}));
