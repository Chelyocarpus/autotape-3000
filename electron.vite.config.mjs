import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { helperWarning } from './scripts/gsmtc-helper.mjs'

/**
 * Says when the player helper has to be built again. It sits on the window's part because that one is
 * done last, so the message is the last thing printed before the app opens.
 */
function warnAboutOldHelper() {
  const warn = () => {
    const warning = helperWarning(resolve('.'))
    if (warning) console.warn(`\n\x1b[33m${warning.replace(/^/gm, '(!) ')}\x1b[0m`)
  }
  return { name: 'warn-about-old-helper', configureServer: warn, closeBundle: warn }
}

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
    plugins: [react(), tailwindcss(), warnAboutOldHelper()]
  }
})
