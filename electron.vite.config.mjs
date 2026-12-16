import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts')
        }
      }
    },
    plugins: [externalizeDepsPlugin({ include: ['electron'] })]
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts')
        }
      }
    },
    plugins: [externalizeDepsPlugin({ include: ['electron'] })]
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve('src/renderer/src'),
        '@renderer': resolve('src/renderer/src')
      }
    },
    build: {
      // electron-vite's renderer preset defaults to minify: false, which shipped a
      // ~1.2 MB readable bundle. Minifying is safe here (no reliance on function names)
      // and shrinks what V8 has to read and parse on every launch.
      minify: 'esbuild'
    },
    plugins: [react(), tailwindcss()]
  }
})
