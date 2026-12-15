import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import authRoutes from './routes/auth';
import healthRoutes from './routes/health';
import slotRoutes from './routes/slots';
import parcelRoutes from './routes/parcels';
import deviceRoutes from './routes/device';
import studentRoutes from './routes/students';
import dashboardRoutes from './routes/dashboard';

const app=express();
app.set('trust proxy', process.env.NODE_ENV === 'production' ? 1 : false);
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  // The ID scanner needs the camera on this origin only.
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  next();
});
// Request log: method, route path with identifiers masked, status, duration. Never bodies, cookies,
// headers, query strings or registration numbers (student IDs are treated as personal data).
const maskPath = (path: string) => path
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
  .replace(/^\/api\/students\/[^/]+/, '/api/students/:registrationNo');
app.use('/api', (req, res, next) => {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    // Health checks and the ESP32's 1–2 s polling would flood the log; only their failures are logged.
    if (process.env.NODE_ENV === 'test' || ((req.path.startsWith('/health') || req.path.startsWith('/device/')) && res.statusCode < 400)) return;
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    console.log(JSON.stringify({ at: new Date().toISOString(), method: req.method, path: maskPath('/api' + req.path), status: res.statusCode, ms: Math.round(ms) }));
  });
  next();
});
// Defence in depth against cross-site requests (the session cookie is already SameSite=Strict):
// a state-changing browser request must come from this site's own origin. The ESP32 sends no
// Origin header and authenticates with its device key, so it is unaffected.
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next();
  const allowed = new Set([`${req.protocol}://${req.get('host')}`, ...(process.env.CORS_ORIGIN ? [process.env.CORS_ORIGIN] : [])]);
  if (!allowed.has(origin)) return res.status(403).json({ error: 'Cross-site request blocked' });
  next();
});
app.use(express.json({limit:'32kb'}));
if (process.env.CORS_ORIGIN) app.use(cors({ origin: process.env.CORS_ORIGIN, credentials: true }));
app.use('/api/auth',authRoutes);
app.use('/api/health',healthRoutes);
app.use('/api/slots',slotRoutes);
app.use('/api/parcels',parcelRoutes);
app.use('/api/students',studentRoutes);
app.use('/api/device',deviceRoutes);
app.use('/api/dashboard',dashboardRoutes);
app.use('/api',(_req,res)=>res.status(404).json({error:'Not found'}));
const frontendDist=resolve(__dirname,'../../frontend/dist');
// Hashed build assets never change, so they can be cached for a year. index.html must always be
// revalidated: a cached copy would keep pointing at asset files a new deploy has removed.
if(existsSync(frontendDist)) app.use(express.static(frontendDist,{index:'index.html',setHeaders:(res,file)=>{
  res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache');
}}));
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const bodyError = error as { type?: string; status?: number };
  if (bodyError?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON' });
  if (bodyError?.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large' });
  if (error instanceof Error) {
    console.error('Request failed:', error.message);

    if (process.env.NODE_ENV !== 'production') {
      console.error(error.stack);
    }
  } else {
    console.error('Request failed with a non-Error value:', error);
  }

  res.status(500).json({ error: 'Internal server error' });
});
export default app;
if (require.main === module) {
  const port=Number(process.env.PORT)||5050;
  app.listen(port,()=>console.log(`SmartPick backend listening on ${port}`));
}
