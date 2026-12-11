import { serve } from '@hono/node-server'
import { handle } from '@hono/node-server/vercel'
import postgres from 'postgres'
import dotenv from 'dotenv'
import { createApp } from './app.js'

dotenv.config()

// Determine if we are on Vercel
const isVercel = process.env.VERCEL === '1';

// Log environment for debugging
console.log(`[Server] Starting up. Env: ${process.env.NODE_ENV}, Vercel: ${isVercel}`);

const dbUrl = process.env.DATABASE_URL!;
const isLocalDb = dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');

const sql = postgres(dbUrl, {
  // Always use SSL for remote databases (e.g. Supabase), regardless of DEPLOY_MODE/NODE_ENV
  ssl: isLocalDb ? false : 'require',
  prepare: false, // Disable prepared statements for Supabase Transaction Pooler (port 6543)
  idle_timeout: isVercel ? 1 : 20,
  connect_timeout: 10,
  max: isVercel ? 1 : 10, // Keep 1 connection per serverless lambda, allow concurrency in local dev
})
const app = createApp(sql)

if (process.env.NODE_ENV !== 'production') {
  console.log(`Server is running on port ${process.env.PORT || 3000}`)
  serve({
    fetch: app.fetch,
    port: Number(process.env.PORT || 3000)
  })
}

export default handle(app)