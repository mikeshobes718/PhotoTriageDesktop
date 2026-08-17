// Serial album-add queue. Pending work lives in an array so cancel can
// discard the backlog instead of letting an unbounded promise chain run it.
function createAlbumAddQueue({
  abortController,
  albumName,
  addBatch,
  recordAdds,
  onAdded,
  batchSize = 50,
  skipUUIDs = null,
}) {
  const pendingBatches = [];
  let pendingUUIDs = [];
  let cancelled = false;
  let pumping = false;
  let inFlightCount = 0;
  let pumpPromise = Promise.resolve();

  function queuedPhotos() {
    return pendingUUIDs.length + pendingBatches.reduce((n, b) => n + b.length, 0);
  }

  function queuedBatches() {
    return pendingBatches.length + (pendingUUIDs.length ? 1 : 0);
  }

  function discard() {
    const batches = queuedBatches();
    const photos = queuedPhotos();
    cancelled = true;
    pendingBatches.length = 0;
    pendingUUIDs = [];
    return { batches, photos };
  }

  function alreadyInAlbum(uuid) {
    return !!(skipUUIDs && skipUUIDs.has(uuid));
  }

  function enqueue(uuid) {
    if (cancelled || abortController.signal.aborted) return;
    if (alreadyInAlbum(uuid)) return;
    pendingUUIDs.push(uuid);
    if (pendingUUIDs.length >= batchSize) flush();
  }

  function flush() {
    if (!albumName || pendingUUIDs.length === 0) return;
    if (cancelled || abortController.signal.aborted) {
      pendingUUIDs = [];
      return;
    }
    const ready = skipUUIDs
      ? pendingUUIDs.splice(0).filter((u) => !skipUUIDs.has(u))
      : pendingUUIDs.splice(0);
    if (ready.length) pendingBatches.push(ready);
    pump();
  }

  function pump() {
    if (pumping) return pumpPromise;
    pumping = true;
    pumpPromise = albumAddWorker().finally(() => {
      pumping = false;
    });
    return pumpPromise;
  }

  async function albumAddWorker() {
    if (abortController.signal.aborted) return;
    while (pendingBatches.length) {
      if (abortController.signal.aborted || cancelled) {
        pendingBatches.length = 0;
        pendingUUIDs = [];
        return;
      }
      const raw = pendingBatches.shift();
      const batch = skipUUIDs ? raw.filter((u) => !skipUUIDs.has(u)) : raw;
      if (!batch || !batch.length) continue;
      if (abortController.signal.aborted || cancelled) return;
      inFlightCount = batch.length;
      let count = 0;
      try {
        count = await addBatch(albumName, batch, () => cancelled || abortController.signal.aborted);
      } finally {
        inFlightCount = 0;
      }
      if (cancelled || abortController.signal.aborted) return;
      if (count > 0) {
        const confirmed = batch.slice(0, count);
        recordAdds(albumName, confirmed);
        if (skipUUIDs) for (const u of confirmed) skipUUIDs.add(u);
      }
      if (onAdded) onAdded(count);
    }
  }

  async function drain() {
    if (abortController.signal.aborted || cancelled) {
      discard();
      await pumpPromise;
      return;
    }
    flush();
    await pumpPromise;
    if (!cancelled && !abortController.signal.aborted && (pendingUUIDs.length || pendingBatches.length)) {
      return drain();
    }
  }

  function nextBatchSize() {
    if (inFlightCount) return inFlightCount;
    if (pendingBatches.length && pendingBatches[0] && pendingBatches[0].length) return pendingBatches[0].length;
    if (pendingUUIDs.length) return Math.min(pendingUUIDs.length, batchSize);
    return 0;
  }

  return {
    enqueue,
    flush,
    discard,
    drain,
    queuedPhotos,
    queuedBatches,
    nextBatchSize,
    inFlight: () => inFlightCount,
    get busy() { return pumping || inFlightCount > 0; },
    get cancelled() { return cancelled; },
  };
}

// One writer at a time so Photos.app is never hit by two album-add osascripts.
function createSerialAlbumWriter(addFn) {
  let tail = Promise.resolve();
  return function serialized(albumName, uuids, isCancelled, childrenSet) {
    const run = tail.then(async () => {
      if (typeof isCancelled === "function" && isCancelled()) return 0;
      return addFn(albumName, uuids, isCancelled, childrenSet);
    }, async () => {
      if (typeof isCancelled === "function" && isCancelled()) return 0;
      return addFn(albumName, uuids, isCancelled, childrenSet);
    });
    tail = run.then(() => {}, () => {});
    return run;
  };
}

module.exports = { createAlbumAddQueue, createSerialAlbumWriter };
