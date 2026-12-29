# Corroded: Survival Island

Juego y servidor online en un solo servicio de Render. Los archivos del juego van dentro de `juego-1.tar.gz` y `juego-2.tar.gz`; Render los descomprime al instalar.

**Render:** New > Blueprint, elige este repositorio. Sin Blueprint: New > Web Service, Build Command `npm install --omit=dev && npm run build`, Start Command `node server.mjs`, Health Check Path `/health`.

## Que los mundos no se borren al actualizar

El servidor guarda todo cada 30 segundos, pero el plan gratis de Render borra el disco en cada actualización. Para que los mundos queden, hay que conectarlo una sola vez a una base de datos gratis:

1. Entra a https://upstash.com y crea una cuenta gratis.
2. **Create Database** (Redis). Región: la más cercana a la de Render.
3. En la base, sección **REST API**, copia `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN`.
4. En Render: tu servicio > **Environment** > agrega esas dos variables con esos valores y guarda.

Para comprobarlo abre `https://TU-SERVIDOR.onrender.com/health`: tiene que decir `"saved":"disk + copy outside"`. No subas el token al repositorio.

La otra forma es un plan pago con disco (ver `render.yaml`).
