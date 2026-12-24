const rescued = new Map<string, unknown>();

/**
 * Code loaded on first use. A browser may remember that a module did not come,
 * and refuse it again without asking: it is asked for under another address.
 */
export async function loadCode<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (e) {
    const url = /imported module: (\S+)/.exec(String(e))?.[1];
    if (!url) throw e;
    const code = rescued.get(url) ?? (await import(`${url}?${Date.now()}`));
    rescued.set(url, code);
    return code as T;
  }
}
