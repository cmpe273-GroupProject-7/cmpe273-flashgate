import { Redis } from 'ioredis';
import { start, env } from '@flashgate/common';
import { buildApp } from './app.js';

const SERVICE = 'query';
const PORT = Number(env('PORT', '3010'));

const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));

const { app } = buildApp({ redis });

const server = start(app, SERVICE, PORT);

server.on('close', () => redis.quit());
