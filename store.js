// Remembers finished listening in this browser, so an interrupted lecture carries on where it
// stopped and a finished one opens at once. Everything still works when the browser refuses.

const open = () =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open("clipwise", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("lectures");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

async function use(mode, act) {
  try {
    const database = await open();
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("lectures", mode);
      const request = act(transaction.objectStore("lectures"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    }).finally(() => database.close());
  } catch {
    return undefined;
  }
}

export const recall = (key) => use("readonly", (store) => store.get(key));
export const remember = (key, value) => use("readwrite", (store) => store.put(value, key));
