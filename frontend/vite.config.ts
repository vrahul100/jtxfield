import { defineConfig, type Connect } from 'vite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import autoprefixer from 'autoprefixer'
import tailwindcss from 'tailwindcss'
import tailwindConfig from './tailwind.config.js'

const landing = fileURLToPath(new URL('../index.html', import.meta.url))
const serveLanding: Connect.NextHandleFunction = (req, res, next) => {
    if (!['/', '/index.html'].includes(req.url?.split('?')[0] ?? '')) return next()
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(readFileSync(landing))
}

export default defineConfig({
    plugins: [react(), {
        name: 'jentyx-landing',
        configureServer(server) { server.middlewares.use(serveLanding) },
        configurePreviewServer(server) { server.middlewares.use(serveLanding) },
        generateBundle() {
            this.emitFile({ type: 'asset', fileName: 'landing.html', source: readFileSync(landing) })
        },
    }],
    css: {
        postcss: {
            plugins: [tailwindcss(tailwindConfig), autoprefixer()],
        },
    },
    server: {
        host: '127.0.0.1',
        port: 5173,
        proxy: {
            '/api': {
                target: 'http://localhost:3000',
                changeOrigin: true,
            },
            '/twhook': {
                target: 'http://localhost:3000',
                changeOrigin: true,
            },
        },
    },
})
