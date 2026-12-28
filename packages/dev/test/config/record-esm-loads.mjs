const loaded = new Set();

export function initialize(port) {
  port.once("message", () => {
    port.postMessage([...loaded]);
    port.close();
  });
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  loaded.add(url);
  return result;
}
