import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Renderer build. `base: './'` keeps asset URLs relative so the bundle works from
// both the Electron file:// origin and the loopback HTTP server.
export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react()],
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      output: {
        // Keep the framework runtime in its own chunk. Besides better caching,
        // this keeps every renderChunk input under esbuild's 1 MiB temp-file
        // threshold, which otherwise fails with "Access is denied" on Windows
        // when esbuild cleans up its temp input file.
        manualChunks(id) {
          if (id.includes('node_modules')) return 'vendor';
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
  },
});
