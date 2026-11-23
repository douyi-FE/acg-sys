import 'reflect-metadata'
import { NestFactory } from '@nestjs/core'
import { ValidationPipe } from '@nestjs/common'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { AppModule } from './app.module'
import { ApiExceptionFilter, DataInterceptor, securityMiddleware } from './common/http'

async function bootstrap() {
  if (!process.env.JWT_ACCESS_SECRET || process.env.JWT_ACCESS_SECRET.length < 32)
    console.warn('[startup] JWT_ACCESS_SECRET is missing or too short; health endpoint will report configuration error')
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: true })
  // Behind reverse proxies req.ip is the proxy's address: all clients would share one rate-limit
  // bucket and audit logs would record the proxy. TRUST_PROXY is the number of trusted proxy hops
  // in front of this process. Keep it unset for direct connections, where X-Forwarded-For is spoofable.
  const hops = Number(process.env.TRUST_PROXY || 0)
  if (Number.isInteger(hops) && hops > 0) app.set('trust proxy', hops)
  else if (hops !== 0) console.warn('[startup] TRUST_PROXY must be a non-negative integer hop count; ignored')
  app.use(securityMiddleware(new Set((process.env.ALLOWED_ORIGINS || process.env.CORS_ORIGIN || 'http://127.0.0.1:8060').split(',').map(value => value.trim()).filter(Boolean))))
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
  app.useGlobalFilters(new ApiExceptionFilter())
  app.useGlobalInterceptors(new DataInterceptor())
  // Match the development launcher's port probe and Vite proxy target.
  // Bind loopback by default. Container deployments explicitly set HOST=0.0.0.0.
  await app.listen(Number(process.env.PORT || 8060), process.env.HOST || '127.0.0.1')
}
void bootstrap()
