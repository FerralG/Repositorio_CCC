require("dotenv").config();

const express = require("express");
const cors = require("cors");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const pool = require("./db");

const app = express();

app.disable("x-powered-by");
// Detrás de Nginx Proxy Manager: con esto req.ip es la IP real del visitante (la que llega en X-Forwarded-For)
app.set("trust proxy", 1);

if (!process.env.JWT_SECRET) {
  console.error("Falta JWT_SECRET en el .env: el servidor no puede iniciar sin él.");
  process.exit(1);
}

// Cabeceras de seguridad básicas
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

const CORREO_REGEX = /^[^\s@]+@[^\s@]+\.com$/;

// Dominio canónico del sitio (se usa en sitemap.xml). Se puede sobrescribir con SITE_URL en .env
const SITE_URL = process.env.SITE_URL || "https://www.viveslarabienesraices.com";

// Convierte un título en un "slug" para la URL:
// "Departamento en Jardines de Virginia" -> "departamento-en-jardines-de-virginia"
function slugify(texto) {
  return String(texto || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "") // quita acentos
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")                      // todo lo que no sea letra/número -> "-"
    .replace(/^-+|-+$/g, "")                           // sin guiones al inicio/fin
    .slice(0, 80);
}

const PAGINAS_PUBLICAS = path.join(__dirname, "PagVL", "PagVL");

/* =========================
   ARCHIVOS SUBIDOS
========================= */
// Borra del disco una imagen de /uploads, pero solo si ninguna fila de propiedad_multimedia la sigue usando
// (algunas imágenes antiguas están compartidas entre propiedades).
async function borrarArchivoSiNadieLoUsa(url) {
  if (!url || !url.startsWith("/uploads/")) return;
  const uso = await pool.query("SELECT 1 FROM propiedad_multimedia WHERE url_archivo = $1 LIMIT 1", [url]);
  if (uso.rows.length > 0) return;
  const ruta = path.join(__dirname, "public", "uploads", path.basename(url)); // basename evita rutas con ../
  try {
    await fs.promises.unlink(ruta);
  } catch (error) {
    if (error.code !== "ENOENT") console.error("No se pudo borrar", ruta, error.message);
  }
}

/* =========================
   BITÁCORA
========================= */
async function registrarBitacora({ usuario_id, usuario_nombre, accion, modulo, descripcion, ip }) {
  try {
    await pool.query(
      `INSERT INTO bitacora (usuario_id, usuario_nombre, accion, modulo, descripcion, ip)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [usuario_id, usuario_nombre, accion, modulo, descripcion, ip]
    );
  } catch (_) { /* silencioso */ }
}

/* =========================
   MIDDLEWARES INICIALES
========================= */
app.use(cors({
  origin: ['http://localhost:3000', 'https://viveslarabienesraices.com', 'https://www.viveslarabienesraices.com', 'https://mx.viveslarabienesraices.com']
}));
app.use(express.json());

// IMPORTANTE (orden en Express): gana la PRIMERA ruta que coincide. Las redirecciones de URLs antiguas
// van ANTES de express.static, o este serviria los .html viejos con 200 en lugar de redirigir.
// REDIRECCIONES 301 (permanentes) desde las URLs antiguas, para no romper enlaces ni posicionamiento
const desdeQuery = (req) => (req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "");

app.get(["/PagVL", "/PagVL/", "/PagVL/index.html", "/index.html"], (req, res) => res.redirect(301, "/"));
app.get("/PagVL/propiedades.html", (req, res) => res.redirect(301, "/propiedades" + desdeQuery(req)));
app.get("/PagVL/privacidad.html", (req, res) => res.redirect(301, "/aviso-de-privacidad"));
app.get(["/PagVL/propiedad-detalle.html", "/propiedad-detalle.html"], async (req, res, next) => {
  const id = parseInt(req.query.id, 10);
  if (!Number.isInteger(id)) return res.status(404).sendFile(path.join(PAGINAS_PUBLICAS, "404.html"));
  try {
    const r = await pool.query(
      "SELECT propiedad FROM propiedades WHERE id = $1 AND estado_publicacion = 'publicada'",
      [id]
    );
    if (r.rows.length === 0) return res.status(404).sendFile(path.join(PAGINAS_PUBLICAS, "404.html"));
    res.redirect(301, `/propiedades/${id}-${slugify(r.rows[0].propiedad)}`);
  } catch (error) {
    next(error);
  }
});

/* =========================
   SERVIR ARCHIVOS ESTÁTICOS Y HTML
========================= */
// 1. Carpetas de recursos globales
app.use(express.static(path.join(__dirname, "public")));
app.use("/js", express.static(path.join(__dirname, "js")));
app.use("/css", express.static(path.join(__dirname, "css")));
app.use("/imagenes", express.static(path.join(__dirname, "imagenes")));
app.use("/public", express.static(path.join(__dirname, "public")));

// 2. Recursos (css, js, imágenes) del sitio público. Los archivos .html ya NO se exponen aquí:
//    las páginas se sirven con rutas limpias (sección 3).
app.use("/images", express.static(path.join(PAGINAS_PUBLICAS, "images")));
app.use("/PagVL", express.static(PAGINAS_PUBLICAS, { index: false, extensions: false }));

// 3. RUTAS LIMPIAS DEL SITIO PÚBLICO
//    /                         -> inicio
//    /propiedades              -> listado (los filtros van en la query: ?ubicacion=veracruz)
//    /propiedades/76-mi-casa   -> detalle ("id-slug")
//    /aviso-de-privacidad      -> aviso de privacidad
//    /envivo                   -> página del evento en vivo (enlace de los anuncios de Meta)
app.get("/", (req, res) => res.sendFile(path.join(PAGINAS_PUBLICAS, "index.html")));
app.get("/propiedades", (req, res) => res.sendFile(path.join(PAGINAS_PUBLICAS, "propiedades.html")));
app.get("/aviso-de-privacidad", (req, res) => res.sendFile(path.join(PAGINAS_PUBLICAS, "privacidad.html")));
app.get("/envivo", (req, res) => res.sendFile(path.join(PAGINAS_PUBLICAS, "envivo.html")));

app.get("/propiedades/:idSlug", async (req, res, next) => {
  const id = parseInt(req.params.idSlug, 10); // "76-departamento-x" -> 76
  if (!Number.isInteger(id)) return next();
  try {
    const r = await pool.query(
      "SELECT propiedad FROM propiedades WHERE id = $1 AND estado_publicacion = 'publicada'",
      [id]
    );
    if (r.rows.length === 0) return next(); // no existe -> 404
    const canonica = `${id}-${slugify(r.rows[0].propiedad)}`;
    // Si el slug no coincide (título cambiado, mayúsculas, solo "76"...), se redirige a la URL correcta
    if (req.params.idSlug !== canonica) return res.redirect(301, `/propiedades/${canonica}`);
    res.sendFile(path.join(PAGINAS_PUBLICAS, "propiedad-detalle.html"));
  } catch (error) {
    next(error);
  }
});

// 4. Ruta para el Panel de Administración de la Inmobiliaria
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public/admin-login.html')));

// Panel de administración
app.get('/admin', (req, res) =>
  res.sendFile(path.join(__dirname, 'public/admin-login.html'))
);

app.get('/admin-usuarios.html', (req, res) =>
  res.sendFile(path.join(__dirname, 'public/admin-usuarios.html'))
);

app.get('/admin-propiedades.html', (req, res) =>
  res.sendFile(path.join(__dirname, 'public/admin-propiedades.html'))
);

/* =========================
   CONFIGURACIÓN DE MULTER
========================= */
const uploadsDir = path.join(__dirname, "public", "uploads");

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    cb(null, uniqueName);
  }
});

const fileFilter = (req, file, cb) => {
  if (file.mimetype.startsWith("image/")) {
    cb(null, true);
  } else {
    cb(new Error("Solo se permiten imágenes"), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 30
  }
});

/* =========================
   RUTAS DE LA API (TEST Y LOGIN)
========================= */
app.get("/api/test-db", async (req, res) => {
  try {
    const resultado = await pool.query("SELECT NOW()");
    res.json({
      mensaje: "Conexión a Neon correcta",
      fecha: resultado.rows[0]
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Error al consultar la base de datos"
    });
  }
});

// Límite de intentos fallidos (en memoria): por IP y por usuario, en ventanas de 15 minutos
const VENTANA_LOGIN_MS = 15 * 60 * 1000;
const MAX_FALLOS_LOGIN = Number(process.env.LOGIN_MAX_FALLOS) || 20;
const fallosLogin = new Map(); // clave -> { cuenta, hasta }

function segundosDeBloqueo(clave) {
  const r = fallosLogin.get(clave);
  if (!r) return 0;
  if (Date.now() > r.hasta) { fallosLogin.delete(clave); return 0; }
  return r.cuenta >= MAX_FALLOS_LOGIN ? Math.ceil((r.hasta - Date.now()) / 1000) : 0;
}

function sumarFallo(clave) {
  const r = fallosLogin.get(clave);
  if (!r || Date.now() > r.hasta) fallosLogin.set(clave, { cuenta: 1, hasta: Date.now() + VENTANA_LOGIN_MS });
  else r.cuenta++;
}

setInterval(() => {
  const ahora = Date.now();
  for (const [clave, r] of fallosLogin) if (ahora > r.hasta) fallosLogin.delete(clave);
}, VENTANA_LOGIN_MS).unref();

// Hash de relleno: así tarda lo mismo comprobar un usuario que no existe que uno que sí
const HASH_FALSO = bcrypt.hashSync("contraseña-que-no-existe", 10);

app.post("/api/login", async (req, res) => {
  try {
    const { usuario, password } = req.body;

    if (!usuario || !password || typeof usuario !== "string" || typeof password !== "string") {
      return res.status(400).json({
        error: "Usuario y contraseña son obligatorios"
      });
    }

    const claveIp = "ip:" + req.ip;
    const claveUsuario = "u:" + usuario.toLowerCase();
    const espera = Math.max(segundosDeBloqueo(claveIp), segundosDeBloqueo(claveUsuario));
    if (espera > 0) {
      res.set("Retry-After", String(espera));
      return res.status(429).json({
        error: "Demasiados intentos. Intenta de nuevo en unos minutos."
      });
    }

    const resultado = await pool.query(
      "SELECT * FROM usuarios WHERE usuario = $1 AND activo = TRUE",
      [usuario]
    );

    const user = resultado.rows[0];
    const passwordCorrecta = await bcrypt.compare(password, user ? user.password_hash : HASH_FALSO);

    // Mismo mensaje para "no existe", "inactivo" y "contraseña incorrecta": no revela qué usuarios existen
    if (!user || !passwordCorrecta) {
      sumarFallo(claveIp);
      sumarFallo(claveUsuario);
      registrarBitacora({
        usuario_id: null,
        usuario_nombre: usuario.slice(0, 100),
        accion: "LOGIN_FALLIDO",
        modulo: "AUTH",
        descripcion: "Intento de inicio de sesión fallido",
        ip: req.ip
      });
      return res.status(401).json({
        error: "Usuario o contraseña incorrectos"
      });
    }

    fallosLogin.delete(claveUsuario);

    const token = jwt.sign(
      {
        id: user.id,
        usuario: user.usuario,
        rol: user.rol
      },
      process.env.JWT_SECRET,
      { expiresIn: "8h" }
    );

    registrarBitacora({
      usuario_id: user.id,
      usuario_nombre: user.nombre_completo,
      accion: "LOGIN",
      modulo: "AUTH",
      descripcion: "Inicio de sesión: " + user.usuario,
      ip: req.ip
    });

    res.json({
      mensaje: "Login correcto",
      token,
      usuario: {
        id: user.id,
        nombre_completo: user.nombre_completo,
        usuario: user.usuario,
        correo: user.correo,
        rol: user.rol
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Error al iniciar sesión"
    });
  }
});

/* =========================
   MIDDLEWARES DE PROTECCIÓN
========================= */
function verificarTokenOpcional(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) { next(); return; }
  const token = authHeader.split(" ")[1];
  if (!token) { next(); return; }
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.usuario = decoded;
  } catch (e) {}
  next();
}

/*****************************************************************************
 * Nota: El resto de tus rutas de API del sistema permanecen exactamente igual
 *****************************************************************************/
function verificarToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: "Token no proporcionado" });
  const token = authHeader.split(" ")[1];
  if (!token) return res.status(401).json({ error: "Formato de token inválido" });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.usuario = decoded;
    next();
  } catch (error) {
    return res.status(401).json({ error: "Token inválido o expirado" });
  }
}

function permitirRoles(...rolesPermitidos) {
  return (req, res, next) => {
    if (!req.usuario || !rolesPermitidos.includes(req.usuario.rol)) {
      return res.status(403).json({ error: "Acceso denegado" });
    }
    next();
  };
}

app.get("/api/auth/verify", verificarToken, async (req, res) => {
  try {
    const resultado = await pool.query("SELECT activo FROM usuarios WHERE id = $1", [req.usuario.id]);
    if (resultado.rows.length === 0 || !resultado.rows[0].activo) {
      return res.status(401).json({ error: "Usuario no encontrado" });
    }
    res.json({ valido: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error del servidor" });
  }
});

const PWD_REGEX = /^(?=.*[A-Z])(?=.*[0-9])(?=.*[!@#$%^&*()\-_=+\[\]{};':"\\|,.<>/?`~]).{8,}$/;

app.put("/api/auth/cambiar-password", verificarToken, async (req, res) => {
  try {
    const { password_actual, nueva_password } = req.body;
    if (!password_actual || !nueva_password) return res.status(400).json({ error: "Todos los campos son obligatorios" });
    const resultado = await pool.query("SELECT password_hash, nombre_completo FROM usuarios WHERE id = $1", [req.usuario.id]);
    if (resultado.rows.length === 0) return res.status(404).json({ error: "Usuario no encontrado" });
    const coincide = await bcrypt.compare(password_actual, resultado.rows[0].password_hash);
    if (!coincide) return res.status(400).json({ error: "La contraseña actual es incorrecta" });
    if (!PWD_REGEX.test(nueva_password)) return res.status(400).json({ error: "La nueva contraseña no cumple los requisitos de seguridad" });
    const nuevo_hash = await bcrypt.hash(nueva_password, 10);
    await pool.query("UPDATE usuarios SET password_hash = $1 WHERE id = $2", [nuevo_hash, req.usuario.id]);
    registrarBitacora({
      usuario_id: req.usuario.id,
      usuario_nombre: req.usuario.usuario,
      accion: "CAMBIO_PASSWORD",
      modulo: "AUTH",
      descripcion: "El usuario cambió su propia contraseña",
      ip: req.ip
    });
    res.json({ mensaje: "Contraseña actualizada correctamente" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al cambiar la contraseña" });
  }
});

app.get("/api/usuarios", verificarToken, permitirRoles("admin"), async (req, res) => {
  try {
    const resultado = await pool.query(`SELECT id, nombre_completo, usuario, correo, rol, activo, creado_en FROM usuarios ORDER BY creado_en DESC`);
    res.json(resultado.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al obtener usuarios" });
  }
});

app.get("/api/usuarios/admins-count", verificarToken, async (req, res) => {
  try {
    const resultado = await pool.query("SELECT COUNT(*)::int AS count FROM usuarios WHERE rol = 'admin'");
    res.json({ count: resultado.rows[0].count });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al obtener conteo de administradores" });
  }
});

app.post("/api/usuarios", verificarToken, permitirRoles("admin"), async (req, res) => {
  try {
    const { nombre_completo, usuario, correo, password, rol } = req.body;
    if (!nombre_completo || !usuario || !correo || !password || !rol) return res.status(400).json({ error: "Todos los campos son obligatorios" });
    if (!["admin", "editor"].includes(rol)) return res.status(400).json({ error: "Rol no válido" });
    if (!CORREO_REGEX.test(correo)) return res.status(400).json({ error: "Correo electrónico no válido" });
    const existe = await pool.query("SELECT id FROM usuarios WHERE usuario = $1 OR correo = $2", [usuario, correo]);
    if (existe.rows.length > 0) return res.status(409).json({ error: "El usuario o correo ya existe" });
    const password_hash = await bcrypt.hash(password, 10);
    const nuevoUsuario = await pool.query(
      `INSERT INTO usuarios (nombre_completo, usuario, correo, password_hash, rol) VALUES ($1, $2, $3, $4, $5) RETURNING id, nombre_completo, usuario, correo, rol, activo, creado_en`,
      [nombre_completo, usuario, correo, password_hash, rol]
    );
    registrarBitacora({ usuario_id: req.usuario.id, usuario_nombre: req.usuario.usuario, accion: "CREAR", modulo: "USUARIOS", descripcion: nuevoUsuario.rows[0].nombre_completo, ip: req.ip });
    res.status(201).json({ mensaje: "Usuario creado correctamente", usuario: nuevoUsuario.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al crear usuario" });
  }
});

app.put("/api/usuarios/:id", verificarToken, permitirRoles("admin"), async (req, res) => {
  try {
    const { id } = req.params;
    const { nombre_completo, usuario, correo, password, rol } = req.body;
    if (!nombre_completo || !usuario || !correo || !rol) return res.status(400).json({ error: "Campos obligatorios faltantes" });
    if (!["admin", "editor"].includes(rol)) return res.status(400).json({ error: "Rol no válido" });
    if (!CORREO_REGEX.test(correo)) return res.status(400).json({ error: "Correo no válido" });
    const conflicto = await pool.query("SELECT id FROM usuarios WHERE (usuario = $1 OR correo = $2) AND id != $3", [usuario, correo, id]);
    if (conflicto.rows.length > 0) return res.status(409).json({ error: "El usuario o correo ya está en uso" });

    let resultado;
    if (password && password.trim() !== "") {
      const password_hash = await bcrypt.hash(password, 10);
      resultado = await pool.query(`UPDATE usuarios SET nombre_completo = $1, usuario = $2, correo = $3, rol = $4, password_hash = $5 WHERE id = $6 RETURNING *`, [nombre_completo, usuario, correo, rol, password_hash, id]);
    } else {
      resultado = await pool.query(`UPDATE usuarios SET nombre_completo = $1, usuario = $2, correo = $3, rol = $4 WHERE id = $5 RETURNING *`, [nombre_completo, usuario, correo, rol, id]);
    }
    registrarBitacora({ usuario_id: req.usuario.id, usuario_nombre: req.usuario.usuario, accion: "EDITAR", modulo: "USUARIOS", descripcion: resultado.rows[0].nombre_completo, ip: req.ip });
    res.json({ mensaje: "Usuario actualizado", usuario: resultado.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al actualizar" });
  }
});

app.delete("/api/usuarios/:id", verificarToken, permitirRoles("admin"), async (req, res) => {
  try {
    const { id } = req.params;
    const existe = await pool.query("SELECT id, nombre_completo, rol FROM usuarios WHERE id = $1", [id]);
    if (existe.rows.length === 0) return res.status(404).json({ error: "Usuario no encontrado" });
    if (existe.rows[0].rol === "admin") {
      const countResult = await pool.query("SELECT COUNT(*)::int AS count FROM usuarios WHERE rol = 'admin'");
      if (countResult.rows[0].count === 1) return res.status(400).json({ error: "No se puede eliminar al único administrador" });
    }
    await pool.query("DELETE FROM usuarios WHERE id = $1", [id]);
    registrarBitacora({ usuario_id: req.usuario.id, usuario_nombre: req.usuario.usuario, accion: "ELIMINAR", modulo: "USUARIOS", descripcion: existe.rows[0].nombre_completo, ip: req.ip });
    res.json({ mensaje: "Usuario eliminado" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al eliminar" });
  }
});

app.get("/api/propiedades", verificarToken, permitirRoles("admin", "editor"), async (req, res) => {
  try {
    const resultado = await pool.query(`
      SELECT p.*, (SELECT pm.url_archivo FROM propiedad_multimedia pm WHERE pm.propiedad_id = p.id ORDER BY pm.principal DESC, pm.orden ASC LIMIT 1) AS imagen_principal
      FROM propiedades p ORDER BY p.creado_en DESC
    `);
    res.json(resultado.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al obtener propiedades" });
  }
});

app.get("/api/propiedades/:id", verificarToken, permitirRoles("admin", "editor"), async (req, res) => {
  try {
    const { id } = req.params;
    const propiedad = await pool.query("SELECT * FROM propiedades WHERE id = $1", [id]);
    if (propiedad.rows.length === 0) return res.status(404).json({ error: "Propiedad no encontrada" });
    const imagenes = await pool.query("SELECT * FROM propiedad_multimedia WHERE propiedad_id = $1 ORDER BY principal DESC, orden ASC", [id]);
    res.json({ ...propiedad.rows[0], imagenes: imagenes.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error del servidor" });
  }
});

app.post("/api/propiedades", verificarToken, permitirRoles("admin", "editor"), async (req, res) => {
  try {
    const {
      propiedad,
      nivel_piso,
      tipo_operacion,
      tipo_inmueble,
      precio,
      recamaras,
      banos,
      amueblado,
      direccion,
      zona,
      estacionamiento,
      condominio,
      edificio,
      estado_conservacion,
      orientacion_inmueble,
      superficie_construccion_m2,
      superficie_terreno_m2,
      acabados,
      descripcion,
      amenidades,
      coordenadas,
      estado_publicacion
    } = req.body;

    if (
      !propiedad ||
      !tipo_operacion ||
      !tipo_inmueble ||
      precio == null ||
      !direccion
    ) {
      return res.status(400).json({
        error: "Faltan campos obligatorios"
      });
    }

    const resultado = await pool.query(
      `
      INSERT INTO propiedades (
        propiedad,
        nivel_piso,
        tipo_operacion,
        tipo_inmueble,
        precio,
        recamaras,
        banos,
        amueblado,
        direccion,
        zona,
        estacionamiento,
        condominio,
        edificio,
        estado_conservacion,
        orientacion_inmueble,
        superficie_construccion_m2,
        superficie_terreno_m2,
        acabados,
        descripcion,
        amenidades,
        coordenadas,
        estado_publicacion
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
        $11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
        $21,$22
      )
      RETURNING *
      `,
      [
        propiedad,
        nivel_piso || null,
        tipo_operacion,
        tipo_inmueble,
        precio,
        recamaras ?? null,
        banos ?? null,
        amueblado ?? false,
        direccion,
        zona || null,
        estacionamiento ?? null,
        condominio ?? false,
        edificio ?? null,
        estado_conservacion || null,
        orientacion_inmueble || null,
        superficie_construccion_m2 ?? null,
        superficie_terreno_m2 ?? null,
        acabados || null,
        descripcion || null,
        amenidades || null,
        coordenadas || null,
        estado_publicacion || "borrador"
      ]
    );

    registrarBitacora({
      usuario_id: req.usuario.id,
      usuario_nombre: req.usuario.usuario,
      accion: "CREAR",
      modulo: "PROPIEDADES",
      descripcion: resultado.rows[0].propiedad,
      ip: req.ip
    });

    res.status(201).json({
      mensaje: "Propiedad creada correctamente",
      propiedad: resultado.rows[0]
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Error al crear la propiedad"
    });
  }
});

app.post("/api/propiedades/:id/imagenes", verificarToken, permitirRoles("admin", "editor"), upload.array("imagenes", 30), async (req, res) => {
  try {
    const { id } = req.params;
    if (!req.files || req.files.length === 0) return res.status(400).json({ error: "No se enviaron imágenes" });
    const archivosGuardados = [];
    for (let i = 0; i < req.files.length; i++) {
      const url = `/uploads/${req.files[i].filename}`;
      const r = await pool.query(`INSERT INTO propiedad_multimedia (propiedad_id, url_archivo, tipo_archivo, principal, orden) VALUES ($1, $2, $3, $4, $5) RETURNING *`, [id, url, "imagen", i === 0, i + 1]);
      archivosGuardados.push(r.rows[0]);
    }
    registrarBitacora({
      usuario_id: req.usuario.id,
      usuario_nombre: req.usuario.usuario,
      accion: "SUBIR_IMAGENES",
      modulo: "PROPIEDADES",
      descripcion: `${archivosGuardados.length} imagen(es) en la propiedad #${id}`,
      ip: req.ip
    });
    res.status(201).json({ archivos: archivosGuardados });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error" });
  }
});

app.delete("/api/propiedades/:propiedadId/imagenes/:imagenId",
verificarToken,
permitirRoles("admin", "editor"),
async (req, res) => {
    try {

        const { propiedadId, imagenId } = req.params;

        const resultado = await pool.query(
            `SELECT * FROM propiedad_multimedia
             WHERE id = $1
             AND propiedad_id = $2`,
            [imagenId, propiedadId]
        );

        if (resultado.rows.length === 0) {
            return res.status(404).json({
                error: "Imagen no encontrada"
            });
        }

        const imagen = resultado.rows[0];

        await pool.query(
            `DELETE FROM propiedad_multimedia
             WHERE id = $1`,
            [imagenId]
        );

        await borrarArchivoSiNadieLoUsa(imagen.url_archivo);

        registrarBitacora({
            usuario_id: req.usuario.id,
            usuario_nombre: req.usuario.usuario,
            accion: "ELIMINAR_IMAGEN",
            modulo: "PROPIEDADES",
            descripcion: `Imagen de la propiedad #${propiedadId}`,
            ip: req.ip
        });

        res.json({
            mensaje: "Imagen eliminada correctamente"
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            error: "Error al eliminar la imagen"
        });

    }
});

app.patch("/api/propiedades/:propiedadId/imagenes/orden",
verificarToken,
permitirRoles("admin","editor"),
async (req,res)=>{

    const client = await pool.connect();

    try{

        const { propiedadId } = req.params;

        const { imagenes } = req.body;

        if(!Array.isArray(imagenes)){
            return res.status(400).json({
                error:"Formato inválido"
            });
        }

        await client.query("BEGIN");

        for(const img of imagenes){

            await client.query(

                `UPDATE propiedad_multimedia
                 SET
                    orden = $1,
                    principal = $2
                 WHERE
                    id = $3
                 AND
                    propiedad_id = $4`,

                [
                    img.orden,
                    img.principal,
                    img.id,
                    propiedadId
                ]

            );

        }

        await client.query("COMMIT");

        res.json({
            mensaje:"Orden actualizado correctamente"
        });

    }catch(error){

        await client.query("ROLLBACK");

        console.error(error);

        res.status(500).json({
            error:"Error al actualizar el orden"
        });

    }finally{

        client.release();

    }

});

app.put("/api/propiedades/:id", verificarToken, permitirRoles("admin", "editor"), async (req, res) => {
  try {
    const { id } = req.params;

    const {
      propiedad,
      nivel_piso,
      tipo_operacion,
      tipo_inmueble,
      precio,
      recamaras,
      banos,
      amueblado,
      direccion,
      zona,
      estacionamiento,
      condominio,
      edificio,
      estado_conservacion,
      orientacion_inmueble,
      superficie_construccion_m2,
      superficie_terreno_m2,
      acabados,
      descripcion,
      amenidades,
      coordenadas,
      estado_publicacion
    } = req.body;

    const resultado = await pool.query(
      `
      UPDATE propiedades
      SET
        propiedad = $1,
        nivel_piso = $2,
        tipo_operacion = $3,
        tipo_inmueble = $4,
        precio = $5,
        recamaras = $6,
        banos = $7,
        amueblado = $8,
        direccion = $9,
        zona = $10,
        estacionamiento = $11,
        condominio = $12,
        edificio = $13,
        estado_conservacion = $14,
        orientacion_inmueble = $15,
        superficie_construccion_m2 = $16,
        superficie_terreno_m2 = $17,
        acabados = $18,
        descripcion = $19,
        amenidades = $20,
        coordenadas = $21,
        estado_publicacion = $22,
        actualizado_en = NOW()
      WHERE id = $23
      RETURNING *
      `,
      [
        propiedad,
        nivel_piso,
        tipo_operacion,
        tipo_inmueble,
        precio,
        recamaras,
        banos,
        amueblado,
        direccion,
        zona,
        estacionamiento,
        condominio,
        edificio,
        estado_conservacion,
        orientacion_inmueble,
        superficie_construccion_m2,
        superficie_terreno_m2,
        acabados,
        descripcion,
        amenidades,
        coordenadas,
        estado_publicacion,
        id
      ]
    );

    if (resultado.rows.length === 0) {
      return res.status(404).json({
        error: "Propiedad no encontrada"
      });
    }

    registrarBitacora({
      usuario_id: req.usuario.id,
      usuario_nombre: req.usuario.usuario,
      accion: "EDITAR",
      modulo: "PROPIEDADES",
      descripcion: resultado.rows[0].propiedad,
      ip: req.ip
    });

    res.json({
      mensaje: "Propiedad actualizada correctamente",
      propiedad: resultado.rows[0]
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Error al actualizar la propiedad"
    });
  }
});

app.delete("/api/propiedades/:id", verificarToken, permitirRoles("admin", "editor"), async (req, res) => {
  try {
    const { id } = req.params;
    const existe = await pool.query("SELECT propiedad FROM propiedades WHERE id = $1", [id]);
    if (existe.rows.length === 0) return res.status(404).json({ error: "No encontrada" });
    const fotos = await pool.query("SELECT url_archivo FROM propiedad_multimedia WHERE propiedad_id = $1", [id]);
    await pool.query("DELETE FROM propiedades WHERE id = $1", [id]); // las filas de multimedia se borran en cascada
    for (const foto of fotos.rows) await borrarArchivoSiNadieLoUsa(foto.url_archivo);
    registrarBitacora({
      usuario_id: req.usuario.id,
      usuario_nombre: req.usuario.usuario,
      accion: "ELIMINAR",
      modulo: "PROPIEDADES",
      descripcion: existe.rows[0].propiedad,
      ip: req.ip
    });
    res.json({ mensaje: "Eliminada correctamente" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error" });
  }
});

// Estados válidos de una propiedad (los mismos que ofrece el formulario del panel)
const ESTADOS_PUBLICACION = ["borrador", "publicada", "pausada", "vendida", "rentada"];

// Cambio rápido de estado desde la lista (sin tener que reenviar toda la propiedad con PUT)
app.patch("/api/propiedades/:id/estado", verificarToken, permitirRoles("admin", "editor"), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { estado_publicacion } = req.body || {};
    if (!Number.isInteger(id) || !ESTADOS_PUBLICACION.includes(estado_publicacion)) {
      return res.status(400).json({ error: "Estado no válido" });
    }
    const r = await pool.query(
      "UPDATE propiedades SET estado_publicacion = $1, actualizado_en = NOW() WHERE id = $2 RETURNING id, propiedad, estado_publicacion",
      [estado_publicacion, id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: "Propiedad no encontrada" });
    registrarBitacora({
      usuario_id: req.usuario.id,
      usuario_nombre: req.usuario.usuario,
      accion: "EDITAR",
      modulo: "PROPIEDADES",
      descripcion: `${r.rows[0].propiedad}: estado a ${estado_publicacion}`,
      ip: req.ip
    });
    res.json(r.rows[0]);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al cambiar el estado" });
  }
});

// Duplicar una propiedad: copia los datos como borrador y reutiliza las mismas fotos (no copia archivos)
app.post("/api/propiedades/:id/duplicar", verificarToken, permitirRoles("admin", "editor"), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Identificador no válido" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const nueva = await client.query(
      `INSERT INTO propiedades (
         propiedad, nivel_piso, tipo_operacion, tipo_inmueble, precio, recamaras, banos, amueblado,
         direccion, zona, estacionamiento, condominio, edificio, estado_conservacion, orientacion_inmueble,
         superficie_construccion_m2, superficie_terreno_m2, acabados, descripcion, amenidades, coordenadas,
         estado_publicacion
       )
       SELECT
         propiedad || ' (copia)', nivel_piso, tipo_operacion, tipo_inmueble, precio, recamaras, banos, amueblado,
         direccion, zona, estacionamiento, condominio, edificio, estado_conservacion, orientacion_inmueble,
         superficie_construccion_m2, superficie_terreno_m2, acabados, descripcion, amenidades, coordenadas,
         'borrador'
       FROM propiedades WHERE id = $1
       RETURNING id, propiedad, estado_publicacion`,
      [id]
    );
    if (nueva.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Propiedad no encontrada" });
    }
    await client.query(
      `INSERT INTO propiedad_multimedia (propiedad_id, url_archivo, tipo_archivo, principal, orden)
       SELECT $1, url_archivo, tipo_archivo, principal, orden FROM propiedad_multimedia WHERE propiedad_id = $2`,
      [nueva.rows[0].id, id]
    );
    await client.query("COMMIT");
    registrarBitacora({
      usuario_id: req.usuario.id,
      usuario_nombre: req.usuario.usuario,
      accion: "CREAR",
      modulo: "PROPIEDADES",
      descripcion: `${nueva.rows[0].propiedad} (duplicada de #${id})`,
      ip: req.ip
    });
    res.status(201).json(nueva.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(error);
    res.status(500).json({ error: "Error al duplicar la propiedad" });
  } finally {
    client.release();
  }
});

app.get("/api/public/propiedades", async (req, res) => {
  try {
    const resultado = await pool.query(`SELECT p.*, (SELECT pm.url_archivo FROM propiedad_multimedia pm WHERE pm.propiedad_id = p.id ORDER BY pm.principal DESC LIMIT 1) AS imagen_principal FROM propiedades p WHERE p.estado_publicacion = 'publicada' ORDER BY p.creado_en DESC`);
    res.json(resultado.rows.map(p => ({ ...p, slug: slugify(p.propiedad) })));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error" });
  }
});

app.get("/api/public/propiedades/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const propiedad = await pool.query(
      "SELECT * FROM propiedades WHERE id = $1 AND estado_publicacion = 'publicada'",
      [id]
    );

    if (propiedad.rows.length === 0) {
      return res.status(404).json({ error: "Propiedad no encontrada" });
    }

    const imagenes = await pool.query(
      `SELECT *
       FROM propiedad_multimedia
       WHERE propiedad_id = $1
       ORDER BY principal DESC, orden ASC`,
      [id]
    );

    res.json({
      ...propiedad.rows[0],
      slug: slugify(propiedad.rows[0].propiedad),
      imagenes: imagenes.rows
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error del servidor" });
  }
});

app.get("/api/preferencias", verificarToken, async (req, res) => {
  try {
    const resultado = await pool.query("SELECT modo_oscuro, idioma FROM preferencias_usuario WHERE usuario_id = $1", [req.usuario.id]);
    res.json(resultado.rows[0] || { modo_oscuro: false, idioma: "es", sin_guardar: true });
  } catch (error) {
    res.status(500).json({ error: "Error" });
  }
});

app.put("/api/preferencias", verificarToken, async (req, res) => {
  try {
    const { modo_oscuro, idioma } = req.body || {};
    if (typeof modo_oscuro !== "boolean" || !["es", "en"].includes(idioma)) {
      return res.status(400).json({ error: "Preferencias no válidas" });
    }
    await pool.query(
      `INSERT INTO preferencias_usuario (usuario_id, modo_oscuro, idioma)
       VALUES ($1, $2, $3)
       ON CONFLICT (usuario_id)
       DO UPDATE SET modo_oscuro = EXCLUDED.modo_oscuro, idioma = EXCLUDED.idioma, actualizado_en = NOW()`,
      [req.usuario.id, modo_oscuro, idioma]
    );
    res.json({ modo_oscuro, idioma });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al guardar las preferencias" });
  }
});

app.get("/api/bitacora", verificarToken, permitirRoles("admin"), async (req, res) => {
  try {
    const resultado = await pool.query(`SELECT * FROM bitacora ORDER BY creado_en DESC LIMIT 200`);
    res.json(resultado.rows);
  } catch (error) {
    res.status(500).json({ error: "Error" });
  }
});

/* =========================
   SEO: robots.txt, sitemap.xml y página 404
========================= */
app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
    [
      "User-agent: *",
      "Disallow: /admin",
      "Disallow: /api/",
      `Sitemap: ${SITE_URL}/sitemap.xml`,
      ""
    ].join("\n")
  );
});

app.get("/sitemap.xml", async (req, res, next) => {
  try {
    const r = await pool.query(
      "SELECT id, propiedad, actualizado_en FROM propiedades WHERE estado_publicacion = 'publicada' ORDER BY id"
    );
    const urls = [
      { loc: "/" },
      { loc: "/propiedades" },
      { loc: "/aviso-de-privacidad" },
      ...r.rows.map(p => ({
        loc: `/propiedades/${p.id}-${slugify(p.propiedad)}`,
        lastmod: p.actualizado_en ? new Date(p.actualizado_en).toISOString().slice(0, 10) : null
      }))
    ];
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      urls.map(u => `  <url><loc>${SITE_URL}${u.loc}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ""}</url>`).join("\n") +
      "\n</urlset>\n";
    res.type("application/xml").send(xml);
  } catch (error) {
    next(error);
  }
});

// Cualquier ruta que no exista: JSON para /api, página 404 amigable para el resto.
// Debe ir DESPUÉS de todas las rutas.
app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Ruta no encontrada" });
  res.status(404).sendFile(path.join(PAGINAS_PUBLICAS, "404.html"));
});

/* =========================
   CONTROL DE APERTURA DEL PUERTO
========================= */
// Forzamos a que corra estrictamente en el puerto 3002 de tu VPS 
// y escuche en 0.0.0.0 para que Nginx Proxy Manager pueda entrar sin trabas.
const FINAL_PORT = 3002;

app.listen(FINAL_PORT, "0.0.0.0", () => {
  console.log(`Servidor de Producción listo y escuchando en el puerto ${FINAL_PORT}`);
});