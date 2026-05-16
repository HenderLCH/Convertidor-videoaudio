# Youtubemp4

App local para analizar enlaces de YouTube y descargar **vídeo + audio fusionados en MP4** o **solo audio en MP3**. El interfaz usa React (Vite) y el backend es **Express + [yt-dlp](https://github.com/yt-dlp/yt-dlp)**.

## Qué tienes que instalar

| Componente | Para qué sirve |
|------------|----------------|
| **[Node.js](https://nodejs.org/)** (LTS recomendada) | Ejecutar el servidor y la web en desarrollo. |
| **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** | Obtener información y archivos desde YouTube. |
| **[FFmpeg](https://ffmpeg.org/) + ffprobe** | Fusionar vídeo/audio en MP4 y convertir a MP3. Deben estar en la **misma carpeta** (por ejemplo ambos en `...\bin`). |

Sin FFmpeg no funcionarán los MP4 combinados ni la extracción MP3, aunque yt-dlp esté instalado.

### Instalar yt-dlp y FFmpeg (solo comandos)

Tras ejecutarlos, **cierra y vuelve a abrir el terminal o el IDE** para que cargue el `PATH` (o usa `YT_DLP_PATH` / `FFMPEG_PATH` si siguen sin detectarse).

#### Windows (PowerShell o CMD)

Con **WinGet** (recomendado para combinar con esta app: **FFmpeg for yt-dlp** trae `ffmpeg` y `ffprobe` alineados con yt-dlp):

```powershell
winget install -e --id yt-dlp.yt-dlp
winget install -e --id yt-dlp.FFmpeg
```

Alternativa con build completo **Gyan**:

```powershell
winget install -e --id Gyan.FFmpeg
winget install -e --id yt-dlp.yt-dlp
```

Comprueba que existan **ffmpeg** y **ffprobe** en la misma carpeta (`bin`). Si instalas FFmpeg por otra vía y solo aparece `ffmpeg` sin `ffprobe`, necesitas un paquete completo y, si hace falta, define **`FFMPEG_PATH`** en esa carpeta `bin`.

Si **yt-dlp** no aparece en WinGet o falla la instalación, usa **pip** con Python instalado:

```powershell
python -m pip install -U yt-dlp
```

(o `py -m pip install -U yt-dlp`).

Opcional (solo verificación):

```powershell
ffmpeg -version
ffprobe -version
yt-dlp --version
```

#### macOS (Homebrew)

```bash
brew update
brew install ffmpeg yt-dlp
```

#### Debian / Ubuntu

```bash
sudo apt update
sudo apt install -y ffmpeg yt-dlp
```

#### Fedora

```bash
sudo dnf install -y ffmpeg yt-dlp
```

#### Arch Linux

```bash
sudo pacman -S ffmpeg yt-dlp
```

## Variables de entorno (opcionales)

| Variable | Descripción |
|----------|-------------|
| `PORT` | Puerto del API (por defecto **8787**). |
| `YT_DLP_PATH` | Ruta al ejecutable **`yt-dlp`** (útil si no está en PATH). |
| `FFMPEG_PATH` | Ruta a **`ffmpeg`** o al directorio que contiene **`ffmpeg` y ffprobe**. |
| `YT_DLP_DEBUG` | Ponla a `1` o `true` para más trazas de detección de yt-dlp/FFmpeg. |
| `YT_DLP_COOKIES_FROM_BROWSER` | Navegador del que yt-dlp leerá sesión para YouTube (p. ej. `chrome`, `firefox`, `edge`). Útil si aparece **HTTP 403 Forbidden**. Cierra ese navegador antes o puede fallar el acceso al perfil. |
| `YT_DLP_COOKIES` | Ruta absoluta a **`cookies.txt`** compatible con yt-dlp. Alternativa a la variable anterior. |

## Error «HTTP Error 403: Forbidden» al descargar

No suele indicar que la instalación esté incompleta. **YouTube** puede devolver **403** cuando bloquea o no acepta la petición que hace yt-dlp (cambios frecuentes del lado servidor, cliente usado sin cookies, VPN/red, contenido que exige estar identificado, etc.).

Pasos típicos:

1. **Actualizar yt-dlp** y reiniciar el servidor:

   ```powershell
   yt-dlp -U
   ```

   Si lo instalaste con pip:

   ```powershell
   python -m pip install -U yt-dlp
   ```

2. Si sigue igual, **usar cookies del navegador** (muchas veces necesario):

   ```powershell
   set YT_DLP_COOKIES_FROM_BROWSER=chrome
   npm run dev
   ```

   Sustituye `chrome` por `firefox`, `edge`, etc., y **cierra ese navegador** antes para que yt-dlp pueda leer el perfil.

   O bien exporta un `cookies.txt` y define **`YT_DLP_COOKIES`** con la ruta completa.

3. Prueba sin **VPN** u otra red si el proveedor marca la IP como “no habitual” para YouTube.

## Instalación del proyecto

En la carpeta raíz del repositorio:

```bash
npm install
npm install --prefix client
```

## Ejecutar en desarrollo

```bash
npm run dev
```

- Interfaz: la URL que muestre Vite (normalmente **http://localhost:5173**). Las peticiones a `/api` se reenvían al backend en **http://localhost:8787**.

Solo servidor:

```bash
npm run server
```

## Compilar y previsualizar el cliente

```bash
npm run build
npm run preview
```

(El servidor API debe estar en marcha aparte si quieres usar la API con `vite preview`; el `preview` también proxifica `/api` hacia `localhost:8787`.)

## Comprobar estado

Abre **`GET http://localhost:8787/api/health`**: debe indicar si **yt-dlp** y **FFmpeg** se detectaron correctamente.

## Uso y responsabilidad

Respeta los términos de YouTube y la legislación aplicable; descarga contenido solo cuando tengas derecho a hacerlo (uso personal, contenido propio o con permiso).
