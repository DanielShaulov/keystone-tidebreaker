import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 5000,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'three',
              test: /[\\/]node_modules[\\/](three|postprocessing)[\\/]/,
            },
            {
              name: 'rapier',
              test: /[\\/]node_modules[\\/]@dimforge[\\/]rapier3d-compat[\\/]/,
            },
          ],
        },
      },
    },
  },
  test: {
    include: ['tests/unit/**/*.test.ts'],
  },
});
