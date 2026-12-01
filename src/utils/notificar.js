const MAX_COLA = 100;
const TTL_COLA = 10_000;
const MAX_BUFFER = 64 * 1024;
const cola = [];
let socket;
let autenticado = false;
let temporizadorConexion;
let temporizadorReconexion;
let temporizadorCola;

function depurarCola() {
  clearTimeout(temporizadorCola);
  temporizadorCola = undefined;
  const ahora = Date.now();
  let vencidos = 0;
  while (cola.length && cola[0].vence <= ahora) {
    cola.shift();
    vencidos++;
  }
  if (vencidos) console.warn("NotificacionesBiblioTK: se descartaron mensajes vencidos.");
  if (cola.length) {
    temporizadorCola = setTimeout(depurarCola, Math.max(1, cola[0].vence - ahora));
    temporizadorCola.unref();
  }
}

function programarReconexion() {
  if (socket || temporizadorReconexion) return;
  temporizadorReconexion = setTimeout(() => {
    temporizadorReconexion = undefined;
    conectar();
  }, 1000);
  temporizadorReconexion.unref();
}

function desconectar(conexion) {
  if (socket !== conexion) return;
  socket = undefined;
  autenticado = false;
  clearTimeout(temporizadorConexion);
  temporizadorConexion = undefined;
  try {
    if (conexion.readyState < WebSocket.CLOSING) conexion.close();
  } catch {
    console.warn("NotificacionesBiblioTK: no se pudo cerrar la conexión.");
  }
  programarReconexion();
}

function vaciarCola() {
  depurarCola();
  const conexion = socket;
  while (conexion && socket === conexion && autenticado &&
    conexion.readyState === WebSocket.OPEN && cola.length) {
    // Se retira antes de send para no repetir un envío de resultado incierto.
    const mensaje = cola.shift();
    if (conexion.bufferedAmount + mensaje.bytes > MAX_BUFFER) {
      console.warn("NotificacionesBiblioTK: se descartó un mensaje por saturación del buffer.");
      continue;
    }
    try {
      conexion.send(mensaje.texto);
    } catch {
      console.warn("NotificacionesBiblioTK: falló un envío; el mensaje no se reintentará.");
      desconectar(conexion);
      break;
    }
  }
  depurarCola();
}

function conectar() {
  if (socket || temporizadorReconexion) return;
  try {
    const url = new URL(process.env.NOTIFICACIONES_URL?.trim() ||
      "http://localhost:3006/NotificacionesBiblioTK");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new Error("URL base inválida");
    }
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/interno/ws`;
    const conexion = new WebSocket(url.toString());
    socket = conexion;
    autenticado = false;
    let autenticacionEnviada = false;
    temporizadorConexion = setTimeout(() => {
      if (socket !== conexion) return;
      console.warn("NotificacionesBiblioTK: venció el plazo de conexión o autenticación.");
      desconectar(conexion);
    }, 5000);
    temporizadorConexion.unref();

    conexion.addEventListener("open", () => {
      if (socket !== conexion) return;
      try {
        const texto = JSON.stringify({
          accion: "autenticar",
          clave: process.env.NOTIFICACIONES_CLAVE?.trim() || "",
        });
        if (conexion.bufferedAmount + Buffer.byteLength(texto) > MAX_BUFFER) {
          throw new Error("Autenticación demasiado grande");
        }
        conexion.send(texto);
        autenticacionEnviada = true;
      } catch {
        console.warn("NotificacionesBiblioTK: no se pudo enviar la autenticación.");
        desconectar(conexion);
      }
    });

    conexion.addEventListener("message", (evento) => {
      if (socket !== conexion) return;
      let respuesta;
      try {
        if (typeof evento.data !== "string" || evento.data.length > 4096) {
          throw new Error("Respuesta inválida");
        }
        respuesta = JSON.parse(evento.data);
        if (!respuesta || typeof respuesta !== "object" || Array.isArray(respuesta)) {
          throw new Error("Respuesta inválida");
        }
        if (respuesta.accion === "autenticado" && autenticacionEnviada && !autenticado) {
          autenticado = true;
          clearTimeout(temporizadorConexion);
          temporizadorConexion = undefined;
          vaciarCola();
          return;
        }
        if (respuesta.accion === "recibido" && autenticado) return;
        if (respuesta.accion === "error" && typeof respuesta.message === "string") {
          console.warn("NotificacionesBiblioTK: el receptor rechazó un mensaje.");
          if (!autenticado) desconectar(conexion);
          return;
        }
        throw new Error("Respuesta inválida");
      } catch {
        console.warn("NotificacionesBiblioTK: se recibió una respuesta inválida.");
        desconectar(conexion);
      }
    });

    conexion.addEventListener("error", () => {
      if (socket !== conexion) return;
      console.warn("NotificacionesBiblioTK: error de conexión.");
      desconectar(conexion);
    });
    conexion.addEventListener("close", (evento) => {
      if (socket !== conexion) return;
      console.warn(evento.code === 1008
        ? "NotificacionesBiblioTK: el receptor rechazó la autenticación."
        : "NotificacionesBiblioTK: se cerró la conexión.");
      desconectar(conexion);
    });
  } catch {
    console.warn("NotificacionesBiblioTK: no se pudo abrir la conexión; revise la configuración.");
    programarReconexion();
  }
}

function encolar(mensaje) {
  let texto;
  let bytes;
  try {
    texto = JSON.stringify(mensaje);
    bytes = Buffer.byteLength(texto);
  } catch {
    console.warn("NotificacionesBiblioTK: se descartó un mensaje no serializable.");
    return;
  }
  if (bytes > MAX_BUFFER) {
    console.warn("NotificacionesBiblioTK: se descartó un mensaje demasiado grande.");
    return;
  }
  depurarCola();
  if (cola.length >= MAX_COLA) {
    cola.shift();
    console.warn("NotificacionesBiblioTK: cola llena; se descartó el mensaje más antiguo.");
  }
  cola.push({ texto, bytes, vence: Date.now() + TTL_COLA });
  conectar();
  vaciarCola();
}

export function notificar(tipo, datos) {
  encolar({ accion: "evento", tipo, datos });
}
