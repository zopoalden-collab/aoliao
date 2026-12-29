<div align="center">

<img src="public/icons/emblem-256.png" width="96" alt="Àoliáo或" />

# Àoliáo或

**Mensajería privada cifrada de extremo a extremo. Agrega contactos únicamente escaneando su código QR.**

Sin número de teléfono · Sin correo · Sin registro · Cero texto plano en el servidor

[![License: MIT](https://img.shields.io/badge/License-MIT-c9a96e.svg)](LICENSE)
[![Crypto](https://img.shields.io/badge/E2EE-ECDH%20P--256%20%2B%20AES--256--GCM-5e9b7d.svg)](#modelo-de-seguridad)
[![PWA](https://img.shields.io/badge/PWA-Instalable-c9a96e.svg)](#instalar-como-app)

</div>

---

> **Nota sobre el nombre en GitHub:** La marca oficial dentro de la app, iconos, tarjetas QR y documentación es **`Àoliáo或`**. GitHub solo permite caracteres ASCII en los slugs de repositorio, por eso la URL pública del repositorio usa `aoliao`.

## Características principales

- **Identidad local sin cuentas:** al abrir la app por primera vez, tu navegador genera tus llaves criptográficas (`ECDH P-256` y `ECDSA P-256`) localmente. No pide teléfono, correo ni contraseña en ningún servidor.
- **Intercambio exclusivo por código QR:**
  - **Mi QR privado:** genera un código QR firmado criptográficamente (`aoliao://v1#...`) y permite descargar una **tarjeta PNG de invitación** con estilo editorial.
  - **Escáner integrado:** escanea en vivo desde la **cámara**, **subiendo una imagen/captura** del QR o **pegando el código**.
  - **Verificación de 30 dígitos:** calcula el código de seguridad simétrico (estilo Signal) para confirmar en persona que no existe intermediario (MITM).
- **Cifrado de extremo a extremo real (Web Crypto API):**
  - Acuerdo de llaves **ECDH P-256 + HKDF-SHA-256**.
  - Cifrado de mensajes, imágenes y notas de voz con **AES-256-GCM** y autenticación por sobre **ECDSA P-256**.
- **Mensajería completa:** texto, respuestas citadas, reacciones, imágenes cifradas, notas de voz cifradas, confirmaciones de entrega/lectura, indicador de «escribiendo…» y **mensajes temporales** (`30s`, `5m`, `1h`, `24h`).
- **Privacidad total en el dispositivo:**
  - **PIN de bloqueo local** (verificado con PBKDF2-SHA-256).
  - **Modo sigiloso** (oculta lecturas y «escribiendo…»).
  - **Respaldos cifrados `.aoliao`** (exportación/importación protegida por contraseña).
  - **Botón de pánico** para destruir la bóveda local al instante.
- **Bóveda Eco integrada:** permite probar un intercambio cifrado real (`ECDH + AES-256-GCM`) en un solo dispositivo antes de agregar contactos reales.
- **Tema premium dual:** **Obsidiana y Oro Champán** (oscuro) y **Pergamino** (claro), responsive móvil y escritorio, instalable como **PWA**.

## Modelo de seguridad

| Capa | Tecnología |
| --- | --- |
| Intercambio de llaves | ECDH P-256 + HKDF-SHA-256 |
| Cifrado de contenido | AES-256-GCM (IV aleatorio de 96 bits + AAD) |
| Firma de QR y sobres | ECDSA P-256 con SHA-256 |
| PIN y respaldos `.aoliao` | PBKDF2-SHA-256 (120 000 iteraciones) + AES-256-GCM |
| Servidor Relay | **Blind Relay** en `server/index.js`: solo almacena temporalmente sobres opacos cifrados hasta que el destinatario confirma recepción y luego los elimina |

> **Aviso honesto:** este proyecto está pensado para uso personal/educativo y aún no cuenta con una auditoría criptográfica independiente de terceros.

## Inicio rápido

### Requisitos
- Node.js 20 o superior

### Desarrollo (Frontend + Relay WebSocket)

```bash
npm install
npm run dev:all
```

Abre `http://localhost:5173`. Para probar entre dos personas en el mismo equipo, abre dos ventanas/navegadores (o una pestaña normal y una de incógnito), genera el QR en una y escanéalo/pégalo en la otra.

### Producción (un solo puerto)

```bash
npm install
npm run build
npm start
```

La app y el relay cifrado se sirven juntos en `http://localhost:8787` (healthcheck en `/health`).

### Pruebas automatizadas

```bash
npm test
```

## Despliegue propio (Docker / Render / Railway)

- **Docker:** `docker compose up --build`
- **Render:** incluye `render.yaml` listo para conectar tu repositorio.
- **Railway:** incluye `railway.json` con `Dockerfile`.

Una vez desplegado en tu propio dominio HTTPS (por ejemplo `https://tu-aoliao.onrender.com`), tanto el frontend como el relay `wss://tu-aoliao.onrender.com/ws` funcionan automáticamente desde cualquier lugar del mundo. También puedes apuntar la app a otro relay desde **Ajustes → Servidor Relay Cifrado**.

## App móvil y compartir

- **App web en vivo (Android y iPhone):** [https://aoliao.onrender.com](https://aoliao.onrender.com)
- **APK para Android (7.0+):** descárgala y compártela desde [GitHub Releases](https://github.com/zopoalden-collab/aoliao/releases/latest)
  - Carga instantánea local con la interfaz empaquetada dentro del APK (`https://appassets.androidplatform.net`) y conectada automáticamente al relay cifrado `wss://aoliao.onrender.com/ws`.
  - Incluye permisos nativos de cámara (escaneo QR en vivo), micrófono (notas de voz), selector de archivos (galería/respaldos), menú nativo **Compartir** (tarjetas QR PNG y enlaces), botón atrás y enlaces profundos `aoliao://`.
- **iPhone (iOS):** abre [https://aoliao.onrender.com](https://aoliao.onrender.com) en **Safari → Compartir → Añadir a pantalla de inicio**.

### Compilar el APK localmente

```bash
npm ci
npm run build
rm -rf android/app/src/main/assets/www && mkdir -p android/app/src/main/assets/www
cp -r dist/* android/app/src/main/assets/www/
cd android && gradle assembleRelease --no-daemon
```

## Estructura del proyecto

```text
aoliao/
├── android/              # Proyecto nativo Android (WebView + puente compartir/QR/deep links)
├── server/index.js       # Relay ciego WebSocket + servidor estático seguro
├── src/
│   ├── crypto/e2ee.js    # Criptografía real Web Crypto (ECDH, ECDSA, AES-GCM, PBKDF2)
│   ├── qr/qr.js          # Generación QR, tarjeta PNG compartible, escáner cámara e imagen
│   ├── net/transport.js  # Transporte dual WebSocket + BroadcastChannel local
│   ├── state/store.js    # Almacenamiento local-first y respaldos
│   ├── ui/               # Iconos SVG y utilidades
│   ├── styles.css        # Sistema visual Obsidiana & Oro Champán (CSS puro)
│   └── main.js           # Aplicación completa
├── public/               # Manifiesto PWA, Service Worker e iconos
├── .github/workflows/    # CI + compilación y publicación automática de APK
└── tests/crypto.test.js  # Pruebas unitarias de criptografía
```

## Licencia

MIT © 2026 [zopoalden-collab](https://github.com/zopoalden-collab)
