# Corroded: Survival Island

Juego y servidor online en un solo servicio de Render. Los archivos del juego van dentro de `juego-1.tar.gz` y `juego-2.tar.gz`; Render los descomprime al instalar.

**Render:** New > Blueprint, elige este repositorio. Sin Blueprint: New > Web Service, Build Command `npm install --omit=dev && npm run build`, Start Command `node server.mjs`, Health Check Path `/health`.

En el plan gratis los mundos y los servidores creados por jugadores se pierden en cada reinicio. Para conservarlos hace falta un disco (ver `render.yaml`).
