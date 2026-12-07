import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/queue': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
      '/events': {
        target: 'http://localhost:3010',
        changeOrigin: true,
      },
      '/bookings': {
        target: 'http://localhost:3003',
        changeOrigin: true,
      },
      '/auth': {
        target: 'http://localhost:3003',
        changeOrigin: true,
      },
      '/admin': {
        target: 'http://localhost:3003',
        changeOrigin: true,
      },
    },
  },
})
