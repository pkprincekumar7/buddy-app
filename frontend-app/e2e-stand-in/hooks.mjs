// Node's own TypeScript support (--experimental-transform-types) runs the stand-in, but needs
// file extensions on relative imports, which the web suite's data leaves out ('./builders').
// This resolve hook tries `.ts` when a relative import has no extension and isn't found.
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (err) {
    const relative = specifier.startsWith('.') || specifier.startsWith('/');
    if (relative && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    throw err;
  }
}
