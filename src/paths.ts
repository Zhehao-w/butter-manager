export const pathKey = (path: string) =>
  path.trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
