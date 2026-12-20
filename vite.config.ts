import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const rootDirectory = fileURLToPath(new URL('.', import.meta.url))
const publicDirectory = resolve(rootDirectory, 'public')
const serviceWorkerTemplatePath = resolve(rootDirectory, 'pwa/sw-template.js')

const requiredPublicFiles = [
  'manifest.webmanifest',
  'favicon.svg',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-192.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
  'fonts/dm-sans-latin.woff2',
  'fonts/sora-latin.woff2',
]

function readOutputSource(
  fileName: string,
  bundle: Record<string, { type: string; code?: string; source?: string | Uint8Array }>,
): Buffer {
  const output = bundle[fileName]
  if (output) {
    if (output.type === 'chunk') return Buffer.from(output.code ?? '')
    if (output.source !== undefined) return Buffer.from(output.source)
  }

  const publicFile = resolve(publicDirectory, fileName)
  if (existsSync(publicFile)) return readFileSync(publicFile)

  throw new Error(`Cannot precache missing build asset: ${fileName}`)
}

function nexaServiceWorker(): Plugin {
  return {
    name: 'nexa-service-worker',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const bundleFiles = Object.keys(bundle)
        .filter((fileName) => !fileName.endsWith('.map') && fileName !== 'sw.js')
        .map((fileName) => fileName.replace(/^\/+/, ''))
      const precacheFiles = Array.from(new Set([...bundleFiles, ...requiredPublicFiles])).sort()
      const precacheUrls = precacheFiles.map((fileName) => `/${fileName}`)
      const template = readFileSync(serviceWorkerTemplatePath, 'utf8')

      if (
        !template.includes('__NEXA_CACHE_VERSION__') ||
        !template.includes('__NEXA_PRECACHE__')
      ) {
        throw new Error('Service worker template is missing required placeholders')
      }

      const fingerprint = createHash('sha256').update(template)
      for (const fileName of precacheFiles) {
        fingerprint.update('\0').update(fileName).update('\0')
        fingerprint.update(readOutputSource(fileName, bundle))
      }
      const cacheVersion = fingerprint.digest('hex').slice(0, 12)

      const serviceWorker = template
        .replace('__NEXA_CACHE_VERSION__', cacheVersion)
        .replace('__NEXA_PRECACHE__', JSON.stringify(precacheUrls))

      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: serviceWorker,
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), nexaServiceWorker()],
})
