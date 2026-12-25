// Tailwind 4 runs as its own PostCSS plugin and adds vendor prefixes itself (Lightning CSS),
// so autoprefixer is no longer needed.
export default {
  plugins: {
    '@tailwindcss/postcss': {},
  },
};
