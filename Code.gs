/**
 * BACKEND - GESTIÓN DE DEDICACIÓN NO LECTIVA
 * ------------------------------------------
 * Este script se incrusta en la Google Sheet.
 */

// --- CONFIGURACIÓN DE TABLAS (PESTAÑAS) ---
const SHEET_NAMES = {
  TEACHERS: "Resumen HS",
  CLASSES: "Clases (importado)",
  SETTINGS: "Ajustes",
  RECORDS: "Horario no lectivo",
  ACCESS: "Acceso PIN",
  AUDIT: "Auditoría"
};

// --- VERSIÓN DE LA APP ---
// Se muestra en el panel lateral. Actualizar al publicar cambios.
const APP_VERSION = "1.4.1";

// --- ACCESO POR PIN (RESPALDO DE IDENTIDAD) ---
// La pestaña "Acceso PIN" solo aporta credenciales. Los permisos siguen
// saliendo de Ajustes (admins/lectores) y Resumen HS (docentes).
const PIN_SESSION_HOURS = 8;
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCK_MINUTES = 5;
const PIN_SESSIONS_PROPERTY = "PIN_SESSIONS";

// Logo por defecto si Ajustes!E2 está vacío o no contiene una URL válida.
const APP_LOGO_FALLBACK = "https://drive.google.com/thumbnail?id=1L1bN-w8xzyqWul07ePiEuBvxP7Z83a30";

// --- DEBUG CONFIGURATION ---
const DEBUG_CONFIG = {
  debug: false,
  email: "pablo.felip@example.com" // Email para simular cuando debug = true
};

// --- SERVING WEBAPP ---
function doGet(e) {
  const template = HtmlService.createTemplateFromFile('index');

  // Canal de ejecución (dev/prod) para el indicador de versión.
  // Se puede forzar con ?canal=dev o ?canal=prod en la URL.
  const rawCanal = e && e.parameter ? e.parameter.canal : "";
  const canal = ["dev", "prod", "exec"].includes(String(rawCanal).toLowerCase())
    ? String(rawCanal).toLowerCase()
    : "";
  template.canal = canal;
  template.canalLabel = canal || '—';
  template.appVersion = APP_VERSION;

  // Ficha inicial vía ?docente=CODIGO (alias: codigo). Solo preselecciona:
  // los permisos se comprueban en el servidor al pedir los datos.
  const rawDocente = e && e.parameter ? (e.parameter.docente || e.parameter.codigo || "") : "";
  const initialTeacherCode = String(rawDocente).trim().toUpperCase().slice(0, 12);
  template.initialTeacherCode = initialTeacherCode;

  // URL del despliegue, para construir enlaces directos (?docente=) en la UI.
  let webAppUrl = "";
  try {
    webAppUrl = ScriptApp.getService().getUrl() || "";
  } catch (err) {
    console.error("No se pudo obtener la URL del despliegue:", err);
  }
  template.webAppUrl = webAppUrl;

  // Logo configurable desde Ajustes!E2; si falta, se usa el de por defecto.
  let logoUrl = APP_LOGO_FALLBACK;
  try {
    logoUrl = getLogoUrl(SpreadsheetApp.getActiveSpreadsheet()) || APP_LOGO_FALLBACK;
  } catch (err) {
    console.error("No se pudo leer el logo de Ajustes:", err);
  }
  template.logoUrl = logoUrl;

  // ALLOWALL permite embeber la webapp en otra página (p. ej. la intranet del
  // centro). Se mantiene de forma consciente porque el uso previsto puede
  // requerir el embebido. Si deja de necesitarse, usar XFrameOptionsMode.DEFAULT
  // para evitar clickjacking.
  return template
    .evaluate()
    .setTitle('Gestión Dedicación No Lectiva')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

// --- HELPERS DE IDENTIDAD ---

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

/**
 * Comprueba que el usuario tiene acceso a la app.
 * Perfiles válidos: docente registrado, administrador o lector.
 * Devuelve el contexto para no repetir lecturas de las hojas.
 */
function assertAuthorized(ss, email) {
  // Sin email no hay identidad: evita que una cuenta no identificada
  // pudiera casar con filas vacías de la hoja.
  if (!email) {
    throw new Error("[AUTH] No se ha podido identificar tu cuenta de usuario.");
  }

  const profile = getTeacherProfile(ss, email);
  const isAdmin = checkAdmin(ss, email);
  const isReader = checkReader(ss, email);

  if (!profile && !isAdmin && !isReader) {
    throw new Error("[AUTH] No tienes permisos de acceso o no estás registrado como docente.");
  }

  return { profile, isAdmin, isReader };
}

// --- AUTENTICACIÓN POR PIN ---
// Las funciones internas viven dentro de un IIFE para que no puedan
// invocarse desde google.script.run. Solo se exponen authenticateWithPin
// y revokeMySession; getCurrentUserEmail queda disponible para los endpoints.
const PinAuth = (function () {

/**
 * Devuelve la fila de "Acceso PIN" para un email, o null si no existe.
 * Solo se leen Email y PIN; "Notas" es de uso manual.
 */
function getAccessRecord(ss, email) {
  const sheet = ss.getSheetByName(SHEET_NAMES.ACCESS);
  if (!sheet) {
    throw new Error("Falta la pestaña '" + SHEET_NAMES.ACCESS + "' en la hoja de cálculo.");
  }

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return null;

  const headers = data[0].map(h => String(h).trim().toLowerCase());
  const idxEmail = headers.indexOf("email");
  const idxPin = headers.indexOf("pin");
  if (idxEmail === -1 || idxPin === -1) {
    throw new Error("La pestaña '" + SHEET_NAMES.ACCESS + "' debe tener columnas 'Email' y 'PIN'.");
  }

  const target = normalizeEmail(email);
  const row = data.slice(1).find(r => normalizeEmail(r[idxEmail]) === target);
  if (!row) return null;

  return {
    email: normalizeEmail(row[idxEmail]),
    pin: String(row[idxPin] === null || row[idxPin] === undefined ? "" : row[idxPin]).trim()
  };
}

function getPinLock(email) {
  const cache = CacheService.getScriptCache();
  const until = Number(cache.get("pin_lock:" + email) || 0);
  if (!until || until <= Date.now()) return null;
  return {
    retryAfter: Math.ceil((until - Date.now()) / 1000),
    resetAt: new Date(until).toISOString()
  };
}

function registerPinFailure(email) {
  const cache = CacheService.getScriptCache();
  const failKey = "pin_fail:" + email;
  const fails = Number(cache.get(failKey) || 0) + 1;

  if (fails >= PIN_MAX_ATTEMPTS) {
    const until = Date.now() + PIN_LOCK_MINUTES * 60 * 1000;
    cache.put("pin_lock:" + email, String(until), PIN_LOCK_MINUTES * 60);
    cache.remove(failKey);
    return {
      locked: true,
      retryAfter: PIN_LOCK_MINUTES * 60,
      resetAt: new Date(until).toISOString()
    };
  }

  cache.put(failKey, String(fails), PIN_LOCK_MINUTES * 60);
  return { locked: false, remaining: PIN_MAX_ATTEMPTS - fails };
}

/**
 * Valida email + PIN y devuelve un token de sesión de 8 horas.
 * No crea token si el email no está autorizado en Ajustes/Resumen HS.
 */
function authenticateWithPin(email, pin) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const cleanEmail = normalizeEmail(email);
  const cleanPin = String(pin === null || pin === undefined ? "" : pin).trim();

  if (!cleanEmail || !cleanPin) {
    return { success: false, message: "Introduce email y PIN." };
  }

  const lock = getPinLock(cleanEmail);
  if (lock) {
    return {
      success: false,
      code: "LOCKED",
      retryAfter: lock.retryAfter,
      resetAt: lock.resetAt,
      message: "Demasiados intentos."
    };
  }

  const access = getAccessRecord(ss, cleanEmail);
  if (!access || access.pin !== cleanPin) {
    const state = registerPinFailure(cleanEmail);
    logAccess(cleanEmail, "LOGIN_PIN_FALLIDO");

    if (state.locked) {
      return {
        success: false,
        code: "LOCKED",
        retryAfter: state.retryAfter,
        resetAt: state.resetAt,
        message: "Demasiados intentos."
      };
    }

    return {
      success: false,
      message: "Email o PIN incorrecto. Te quedan " + state.remaining + " intentos."
    };
  }

  // El PIN es correcto, pero el usuario debe existir en Ajustes/Resumen HS.
  try {
    assertAuthorized(ss, cleanEmail);
  } catch (err) {
    console.error("Autorización PIN fallida para " + cleanEmail + ":", err);
    logAccess(cleanEmail, "LOGIN_PIN_DENEGADO");
    return {
      success: false,
      message: "Este email no tiene acceso a la aplicación."
    };
  }

  const pinCache = CacheService.getScriptCache();
  pinCache.remove("pin_fail:" + cleanEmail);
  pinCache.remove("pin_lock:" + cleanEmail);

  const token = createSession(cleanEmail);
  logAccess(cleanEmail, "LOGIN_PIN");

  return { success: true, token: token, email: cleanEmail };
}

function revokeMySession(sessionToken) {
  const email = getSessionEmail(sessionToken);
  revokeSession(sessionToken);
  if (email) {
    logAccess(email, "LOGOUT");
  }
  return { success: true };
}

// --- ALMACÉN DE SESIONES PIN ---
// ScriptProperties permite una caducidad exacta de 8 h; CacheService
// tiene un máximo de 6 h. El mapa se limpia al crear/validar sesiones.

function getPinSessions() {
  const raw = PropertiesService.getScriptProperties().getProperty(PIN_SESSIONS_PROPERTY);
  if (!raw) return {};
  try {
    return JSON.parse(raw) || {};
  } catch (err) {
    console.error("PIN_SESSIONS inválido:", err);
    return {};
  }
}

function savePinSessions(sessions) {
  PropertiesService.getScriptProperties().setProperty(PIN_SESSIONS_PROPERTY, JSON.stringify(sessions));
}

function prunePinSessions(sessions) {
  const now = Date.now();
  Object.keys(sessions).forEach(token => {
    const session = sessions[token];
    if (!session || !session.exp || session.exp < now) {
      delete sessions[token];
    }
  });
}

function createSession(email) {
  const token = Utilities.getUuid();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sessions = getPinSessions();
    prunePinSessions(sessions);
    sessions[token] = {
      email: normalizeEmail(email),
      exp: Date.now() + PIN_SESSION_HOURS * 60 * 60 * 1000
    };
    savePinSessions(sessions);
  } finally {
    lock.releaseLock();
  }
  return token;
}

function getSessionEmail(sessionToken) {
  if (!sessionToken) return null;
  const sessions = getPinSessions();
  const session = sessions[sessionToken];
  if (!session) return null;
  if (!session.exp || session.exp < Date.now()) return null;
  return normalizeEmail(session.email);
}

function getCurrentUserEmail(sessionToken) {
  if (DEBUG_CONFIG.debug) {
    return DEBUG_CONFIG.email;
  }
  if (sessionToken) {
    const email = getSessionEmail(sessionToken);
    if (!email) {
      throw new Error("[AUTH] Tu sesión ha caducado. Vuelve a identificarte.");
    }
    return email;
  }
  return Session.getActiveUser().getEmail();
}

function revokeSession(sessionToken) {
  if (!sessionToken) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sessions = getPinSessions();
    delete sessions[sessionToken];
    savePinSessions(sessions);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Registra un acceso en la pestaña Auditoría usando las mismas columnas
 * que las operaciones de sesión: Timestamp, Actor, Rol, Objetivo, Acción,
 * Slot, Tipo, Grupo. La columna Tipo se deja vacía: está reservada para el
 * tipo de sesión del horario semanal. El acceso se identifica por Acción.
 */
function logAccess(email, action) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const auditSheet = ensureAuditSheet(ss);
    auditSheet.appendRow([
      new Date(),
      email || "",
      "PIN",
      email || "",
      action,
      "",
      "",
      ""
    ]);
  } catch (err) {
    console.error("Error logging access:", err);
  }
}

return {
  authenticateWithPin: authenticateWithPin,
  revokeMySession: revokeMySession,
  getCurrentUserEmail: getCurrentUserEmail
};
})();

// Endpoints públicos expuestos a google.script.run.
function authenticateWithPin(email, pin) {
  return PinAuth.authenticateWithPin(email, pin);
}

function revokeMySession(sessionToken) {
  return PinAuth.revokeMySession(sessionToken);
}

// --- API PÚBLICA (LLAMADA DESDE FRONTEND) ---

/**
 * Carga inicial de toda la información necesaria para la App.
 * 1. Perfil del Usuario (si es docente).
 * 2. Configuración (Tipos de sesión, Grupos).
 * 3. Estructura del Horario (Slots derivados de 'Clases').
 * 4. Calendario Global (Ocupación de todos).
 */
function getInitialData(sessionToken) {
  const userEmail = PinAuth.getCurrentUserEmail(sessionToken);
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  // 1. Identificar Usuario y validar acceso (docente OR admin OR reader)
  const access = assertAuthorized(ss, userEmail);
  const teacherProfile = access.profile;
  const isAdmin = access.isAdmin;
  const isReader = access.isReader;

  // 2. Configuración
  const config = getAppConfig(ss);

  // 3. Estructura Horaria (Slots únicos extraídos de Clases)
  const scheduleSlots = extractScheduleSlots(ss);

  // 4. Mis Registros (Si es docente)
  let myRecords = [];
  if (teacherProfile) {
    myRecords = getTeacherRecords(ss, userEmail);
  }

  // 5. Clases Lectivas (Para validación y visualización)
  const myTeachingClasses = teacherProfile ? getTeachingClasses(ss, teacherProfile.code) : [];

  return {
    user: {
      email: userEmail,
      isAdmin: isAdmin,
      isReader: isReader,
      profile: teacherProfile // null si es solo admin o reader
    },
    config: config,
    schedule: scheduleSlots, // Restored
    myRecords: myRecords,
    myClasses: myTeachingClasses,
    // Lista de docentes para el selector. Las metas solo se envían a administración.
    teachersList: getAllTeachers(ss, isAdmin),
    allRecords: readAllNonTeachingRecords(ss), // Vista global: visible para todo el profesorado autorizado
    allClassesCount: isAdmin ? getAllClassesCount(ss) : {}, // Solo supervisión (admin)
    exceptionalOverlaps: isAdmin ? getExceptionalOverlapCounts(ss) : {}, // Solo supervisión (admin)
    lastUpdate: getLastUpdateForUser(ss, userEmail)
  };
}

/**
 * Endpoint para cambiar de docente (Solo Admin)
 */
/**
 * Endpoint para cambiar de docente (desplegable o ?docente=CODIGO).
 * Acceso: administración (edición), lectores (solo lectura) y el propio
 * docente (su ficha). Las escrituras siguen exigiendo administración:
 * este endpoint solo sirve datos.
 * Las metas (objetivos de supervisión) solo viajan para administración
 * o para la propia ficha.
 */
function getTeacherData(sessionToken, targetEmail) {
  const userEmail = PinAuth.getCurrentUserEmail(sessionToken);
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  const access = assertAuthorized(ss, userEmail);
  const isSelf = normalizeEmail(targetEmail) === normalizeEmail(userEmail);
  if (!access.isAdmin && !access.isReader && !isSelf) {
    throw new Error("Acceso denegado: no puedes consultar la ficha de otro docente.");
  }

  const profile = getTeacherProfile(ss, targetEmail);
  if (!profile) {
    throw new Error("Docente no encontrado.");
  }

  // Metas: datos de supervisión; no se envían a lectores en fichas ajenas.
  if (!access.isAdmin && !isSelf) {
    delete profile.metas;
  }

  return {
    user: {
      email: targetEmail,
      profile: profile
    },
    myRecords: getTeacherRecords(ss, targetEmail),
    myClasses: getTeachingClasses(ss, profile.code),
    lastUpdate: getLastUpdateForUser(ss, targetEmail)
  };
}

// --- HELPER: AUDIT SYSTEM ---

function ensureAuditSheet(ss) {
  let auditSheet = ss.getSheetByName(SHEET_NAMES.AUDIT);
  if (!auditSheet) {
    auditSheet = ss.insertSheet(SHEET_NAMES.AUDIT);
    // Headers: Timestamp, Actor, Rol, Objetivo, Acción, Slot, Tipo, Grupo
    auditSheet.appendRow(["Timestamp", "Actor", "Rol", "Objetivo", "Acción", "Slot", "Tipo", "Grupo"]);
    auditSheet.setFrozenRows(1);
  }
  return auditSheet;
}

function logAudit(actorEmail, targetEmail, action, sessionData) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const auditSheet = ensureAuditSheet(ss);

    // Simplificar slot format
    const startStr = typeof sessionData.start === 'object' ? formatTime(sessionData.start) : sessionData.start;
    const slot = `${sessionData.day} ${startStr}-${sessionData.end}`;

    const timestamp = new Date();
    const role = (normalizeEmail(actorEmail) === normalizeEmail(targetEmail)) ? "Propietario" : "Admin";

    auditSheet.appendRow([
      timestamp,
      actorEmail,
      role,
      targetEmail,
      action,
      slot,
      sessionData.type || "",
      sessionData.group || ""
    ]);
  } catch (e) {
    console.error("Error logging audit:", e);
  }
}

/**
 * Valida y normaliza los datos de una sesión no lectiva.
 * Devuelve { day, start, end, type, group } o lanza un error.
 */
function validateSessionData(ss, sessionData, teacherProfile, isAdmin) {
  const config = getAppConfig(ss);

  // Tipo de actividad: debe existir en Ajustes!A
  const typeInput = String(sessionData.type || "").trim().toLowerCase();
  const canonicalType = config.sessionTypes.find(t =>
    String(t).trim().toLowerCase() === typeInput
  );
  if (!canonicalType) {
    throw new Error("Tipo de actividad no válido.");
  }

  // Día: debe ser uno de los días lectivos
  const canonicalDay = normalizeDay(sessionData.day);
  const validDays = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes"];
  if (!validDays.includes(canonicalDay)) {
    throw new Error("Día no válido.");
  }

  // Franja horaria
  const startMin = timeToMinutes(sessionData.start);
  const endMin = timeToMinutes(sessionData.end);
  if (startMin === null || endMin === null || startMin >= endMin) {
    throw new Error("Franja horaria no válida.");
  }

  // Grupo: obligatorio y restringido para tutorías
  const isTutoria = canonicalType.toLowerCase().includes("tutoría");
  const groupInput = String(sessionData.group || "").trim();
  let canonicalGroup = "";

  if (isTutoria) {
    if (!groupInput) {
      throw new Error("Selecciona un grupo para la tutoría.");
    }

    const allowedGroups = teacherProfile
      ? String(teacherProfile.metas.tutoria || "")
          .split(/[\s,;]+/)
          .map(g => g.trim())
          .filter(g => g && g.toLowerCase() !== "no")
      : [];

    if (allowedGroups.length === 0) {
      if (!isAdmin) {
        throw new Error("No tienes grupos de tutoría asignados.");
      }
      canonicalGroup = groupInput;
    } else {
      const match = allowedGroups.find(g => g.toLowerCase() === groupInput.toLowerCase());
      if (!match) {
        throw new Error("El grupo seleccionado no está asignado a este docente.");
      }
      canonicalGroup = match;
    }
  }

  return {
    day: canonicalDay,
    start: minutesToTime(startMin),
    end: minutesToTime(endMin),
    type: canonicalType,
    group: canonicalGroup
  };
}

/**
 * Guarda una nueva sesión no lectiva
 */
function saveSession(sessionToken, sessionData) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.RECORDS);
  const requesterEmail = PinAuth.getCurrentUserEmail(sessionToken);

  // Validaciones básicas de seguridad
  const access = assertAuthorized(ss, requesterEmail);
  const isAdmin = access.isAdmin;

  // Los lectores (sin perfil docente) son de solo lectura
  if (access.isReader && !access.profile && !isAdmin) {
    throw new Error("Tu perfil es de solo lectura.");
  }

  // Si intenta guardar para otro, verificamos si es admin
  if (normalizeEmail(sessionData.email) !== normalizeEmail(requesterEmail)) {
    if (!isAdmin) {
      throw new Error("No tienes permisos para guardar sesiones de otro usuario.");
    }
  }

  const teacherProfile = (normalizeEmail(sessionData.email) === normalizeEmail(requesterEmail))
    ? access.profile
    : getTeacherProfile(ss, sessionData.email);

  if (!teacherProfile) {
    throw new Error("Docente no encontrado.");
  }

  // Validar y normalizar tipo, día, franja y grupo
  const validated = validateSessionData(ss, sessionData, teacherProfile, isAdmin);
  sessionData.day = validated.day;
  sessionData.start = validated.start;
  sessionData.end = validated.end;
  sessionData.type = validated.type;
  sessionData.group = validated.group;

  const newStart = timeToMinutes(sessionData.start);
  const newEnd = timeToMinutes(sessionData.end);

  // VALIDACIÓN DE SOLAPAMIENTO CON CLASE LECTIVA (por rango)
  // Solo los administradores pueden guardar sesiones que solapen con lectivas
  const teachingClasses = getTeachingClasses(ss, teacherProfile.code);
  const hasClassOverlap = teachingClasses.some(c => {
    if (c.day !== sessionData.day) return false;

    const classStart = timeToMinutes(c.start);
    const classEnd = timeToMinutes(c.end);

    // Fallback a comparación exacta si alguna hora no es parseable
    if (newStart === null || newEnd === null || classStart === null || classEnd === null) {
      return c.start === sessionData.start;
    }

    return newStart < classEnd && newEnd > classStart;
  });

  if (hasClassOverlap && !isAdmin) {
    throw new Error("No tienes permisos para registrar sesiones no lectivas superpuestas a clases regulares. Esta acción requiere autorización de administración.");
  }

  // Sección crítica: lectura + escritura de la hoja de registros
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const lastRow = sheet.getLastRow();

    const valuesToSave = [
      sessionData.email,
      sessionData.day,
      sessionData.start,
      sessionData.end,
      sessionData.type,
      sessionData.group || "",
      sessionData.notes || ""
    ];

    // Upsert: clave única Email + Día + Hora Inicio
    const data = sheet.getDataRange().getValues();

    // Solapamiento con otras sesiones no lectivas del mismo docente
    const hasRecordOverlap = data.slice(1).some(row => {
      if (!row[0] || normalizeEmail(row[0]) !== normalizeEmail(sessionData.email)) return false;
      if (normalizeDay(row[1]) !== sessionData.day) return false;
      if (formatTime(row[2]) === sessionData.start) return false; // fila que se actualizará

      const rowStart = timeToMinutes(row[2]);
      const rowEnd = timeToMinutes(row[3]);
      if (rowStart === null || rowEnd === null) return false;

      return newStart < rowEnd && newEnd > rowStart;
    });

    if (hasRecordOverlap) {
      throw new Error("Ya existe otra sesión no lectiva que se solapa con esta franja.");
    }

    let rowIndexToUpdate = -1;

    // Empezamos en i=1 para saltar cabecera
    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      if (normalizeEmail(row[0]) === normalizeEmail(sessionData.email) && normalizeDay(row[1]) === sessionData.day && formatTime(row[2]) === sessionData.start) {
        rowIndexToUpdate = i + 1; // 1-based index for getRange
        break;
      }
    }

    let auditAction = "CREAR";

    if (rowIndexToUpdate > 0) {
      // Actualizar existente
      sheet.getRange(rowIndexToUpdate, 1, 1, 7).setValues([valuesToSave]);
      auditAction = "ACTUALIZAR";
    } else {
      // Insertar nuevo. Si la hoja solo tiene cabecera y una fila vacía, reutilizarla.
      if (lastRow === 2) {
        const firstCellVal = sheet.getRange(2, 1).getValue();
        if (!firstCellVal || firstCellVal === "") {
          sheet.getRange(2, 1, 1, 7).setValues([valuesToSave]);
          logAudit(requesterEmail, sessionData.email, "CREAR", sessionData);
          return { success: true, lastUpdate: getLastUpdateForUser(ss, sessionData.email) };
        }
      }
      sheet.appendRow(valuesToSave);
      auditAction = "CREAR";
    }

    // AUDIT LOG
    logAudit(requesterEmail, sessionData.email, auditAction, sessionData);

    return {
      success: true,
      lastUpdate: getLastUpdateForUser(ss, sessionData.email)
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Elimina una sesión no lectiva
 */
function deleteSession(sessionToken, sessionData) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.RECORDS);
  const requesterEmail = PinAuth.getCurrentUserEmail(sessionToken);

  // 1. Validar Permisos
  const access = assertAuthorized(ss, requesterEmail);
  const isAdmin = access.isAdmin;

  // Los lectores (sin perfil docente) son de solo lectura
  if (access.isReader && !access.profile && !isAdmin) {
    throw new Error("Tu perfil es de solo lectura.");
  }

  if (normalizeEmail(sessionData.email) !== normalizeEmail(requesterEmail) && !isAdmin) {
    throw new Error("No puedes eliminar sesiones de otro usuario.");
  }

  // 2. Buscar fila a eliminar (con bloqueo para evitar carreras)
  const targetStartStr = formatTime(sessionData.start);
  const targetDay = normalizeDay(sessionData.day);

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const data = sheet.getDataRange().getValues();

    // Empezamos búsqueda desde fila 2 (índice 1) -> Row Index = i + 1
    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      const rowEmail = row[0];
      const rowDay = normalizeDay(row[1]);
      const rowStart = formatTime(row[2]);

      if (normalizeEmail(rowEmail) === normalizeEmail(sessionData.email) && rowDay === targetDay && rowStart === targetStartStr) {
        // Upgrade: Audit Log
        logAudit(requesterEmail, sessionData.email, "ELIMINAR", sessionData);

        const lastRow = sheet.getLastRow();
        const rowIndex = i + 1; // 1-indexed

        // Si es la fila 2 y es la ÚNICA fila de datos, no borrar fila, borrar contenido
        if (rowIndex === 2 && lastRow === 2) {
          sheet.getRange(2, 1, 1, 7).clearContent(); // 7 columnas (incluye notas)
        } else {
          sheet.deleteRow(rowIndex);
        }

        return {
          success: true,
          lastUpdate: getLastUpdateForUser(ss, sessionData.email)
        };
      }
    }

    throw new Error("Sesión no encontrada para eliminar.");
  } finally {
    lock.releaseLock();
  }
}


// --- FUNCIONES PRIVADAS / HELPERS ---

function getTeacherProfile(ss, email) {
  if (!email) return null;
  const sheet = ss.getSheetByName(SHEET_NAMES.TEACHERS);
  const data = sheet.getDataRange().getValues();
  const headers = data[2]; // Encabezados en fila 3 (índice 2)

  // Mapeo columnas (Ajustar índices según estructura real o buscar por nombre)
  // Según requisitos: Col J es "HS no lectivas ajustadas"
  // Buscamos índice por nombre aproximado para ser robustos
  const idxEmail = headers.findIndex(h => {
    const s = String(h).toLowerCase();
    return s.includes("email") || s.includes("correo") || s.includes("mail");
  });

  let idxName = headers.findIndex(h => {
    const s = String(h).toLowerCase();
    return s.includes("docente") || s.includes("nombre") || s.includes("profesor");
  });
  if (idxName === -1) idxName = 0; // Fallback Col A
  const idxCode = headers.findIndex(h => h === "Código" || h === "Codigo");
  const idxMeta = 9; // Col J (índice 9) -> HS no lectivas ajustadas
  const idxGuardias = headers.findIndex(h => String(h).toLowerCase().includes("guardias sem"));
  const idxTutoria = headers.findIndex(h => String(h).toLowerCase().includes("tutoría grupo"));

  // Buscar fila del email (Empezamos datos en fila 4 -> índice 3)
  const targetEmail = normalizeEmail(email);
  const teacherRow = data.slice(3).find(r => normalizeEmail(r[idxEmail]) === targetEmail);

  if (!teacherRow) return null;

  return {
    name: teacherRow[idxName],
    code: teacherRow[idxCode], // Importante para cruzar con "Clases"
    metas: {
      totalNonTeaching: teacherRow[idxMeta], // Objetivo horas J
      guardias: teacherRow[idxGuardias],
      tutoria: teacherRow[idxTutoria]
    }
  };
}

function checkAdmin(ss, email) {
  const sheet = ss.getSheetByName(SHEET_NAMES.SETTINGS);
  // Asumimos admins en Columna C
  const target = normalizeEmail(email);
  const admins = sheet.getRange("C2:C").getValues().flat().filter(String);
  return admins.some(admin => normalizeEmail(admin) === target);
}

function checkReader(ss, email) {
  const sheet = ss.getSheetByName(SHEET_NAMES.SETTINGS);
  // Asumimos lectores en Columna D
  const target = normalizeEmail(email);
  const readers = sheet.getRange("D2:D").getValues().flat().filter(String);
  return readers.some(reader => normalizeEmail(reader) === target);
}

/**
 * Devuelve la URL del logo configurada en Ajustes!E2.
 * Solo acepta http(s); en cualquier otro caso devuelve "".
 */
function getLogoUrl(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.SETTINGS);
  const raw = String(sheet.getRange("E2").getValue() || "").trim();
  return /^https?:\/\//i.test(raw) ? raw : "";
}

function getAppConfig(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.SETTINGS);
  // Tipos sesión: col A, Grupos: col B
  const lastRow = sheet.getLastRow();

  const types = sheet.getRange(`A2:A${lastRow}`).getValues().flat().filter(String);
  const groups = sheet.getRange(`B2:B${lastRow}`).getValues().flat().filter(String);

  return {
    sessionTypes: types,
    groups: groups
  };
}

/**
 * Divide los códigos de docente de la columna D de "Clases (importado)".
 * Admite codocencia (desdoble): "PG", "PG, MN", "PG;MN" o "PG + MN".
 */
function splitTeacherCodes(value) {
  return String(value === null || value === undefined ? "" : value)
    .split(/[,;+/]+/)
    .map(code => code.trim())
    .filter(Boolean);
}

/**
 * Escanea "Clases (importado)" para deducir las franjas horarias válidas.
 * Se basa en que las filas vacías de módulo/docente son descansos.
 */
function extractScheduleSlots(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.CLASSES);
  const data = sheet.getDataRange().getValues();
  // Estructura: A:Grupo, B:Día, C:Modulo, D:Docente, E:Aula, F:Inicio, G:Fin

  // Ignorar cabecera
  const rows = data.slice(1);

  // Una franja es descanso solo si NINGÚN grupo tiene clase en ella.
  // Las filas con módulo/docente vacío solo indican que ese grupo no tiene
  // clase en esa franja, no que la franja completa sea un descanso.
  // Key: "HH:mm-HH:mm"
  const slotsMap = new Map();

  rows.forEach(row => {
    const start = formatTime(row[5]); // F (Objeto Date o String HH:mm)
    const end = formatTime(row[6]);   // G
    const hasModule = row[2] && row[2] !== ""; // C
    // D admite codocencia ("PG, MN"); una celda con solo separadores no cuenta
    const hasTeacher = splitTeacherCodes(row[3]).length > 0; // D

    if (!start || !end) return;

    const key = `${start}-${end}`;

    // Si NO tiene módulo ni docente, es descanso/hueco.
    // Si alguna fila de la misma franja tiene clase, prevalece CLASS.
    const isBreak = !hasModule && !hasTeacher;

    if (!slotsMap.has(key)) {
      slotsMap.set(key, {
        start: start,
        end: end,
        type: isBreak ? 'BREAK' : 'CLASS'
      });
    } else if (slotsMap.get(key).type === 'BREAK' && !isBreak) {
      slotsMap.get(key).type = 'CLASS';
    }
  });

  // Convertir a array y ordenar por hora
  return Array.from(slotsMap.values()).sort((a, b) => a.start.localeCompare(b.start));
}

function getTeachingClasses(ss, teacherCode) {
  const sheet = ss.getSheetByName(SHEET_NAMES.CLASSES);
  const data = sheet.getDataRange().getValues();
  const rows = data.slice(1);

  // Filtrar donde Docente (Col D -> index 3) coincida.
  // La columna admite codocencia (desdoble): "PG, MN" imparten la sesión.
  const targetCode = String(teacherCode === null || teacherCode === undefined ? "" : teacherCode).trim();

  return rows
    .filter(row => splitTeacherCodes(row[3]).some(code => code === targetCode))
    .map(row => {
      const teachers = splitTeacherCodes(row[3]);
      return {
        day: normalizeDay(row[1]), // Día
        start: formatTime(row[5]),
        end: formatTime(row[6]),
        group: row[0],
        module: row[2],
        classroom: row[4],
        teachers: teachers,
        // Compañeros de codocencia (vacío si la clase es individual)
        coTeachers: teachers.filter(code => code !== targetCode)
      };
    });
}

function getTeacherRecords(ss, email) {
  const sheet = ss.getSheetByName(SHEET_NAMES.RECORDS);
  const data = sheet.getDataRange().getValues().slice(1); // Skip header

  const targetEmail = normalizeEmail(email);
  return data
    .filter(row => normalizeEmail(row[0]) === targetEmail)
    .map(row => ({
      email: row[0],
      day: normalizeDay(row[1]),
      start: formatTime(row[2]),
      end: formatTime(row[3]),
      type: row[4],
      group: row[5],
      notes: row[6] || ""
    }));
}

// Helper simple para horas. Normaliza Date y cadenas tipo "9:00" a "HH:mm".
function formatTime(value) {
  if (value instanceof Date) {
    const h = value.getHours().toString().padStart(2, '0');
    const m = value.getMinutes().toString().padStart(2, '0');
    return `${h}:${m}`;
  }
  if (typeof value === 'string') {
    const match = value.trim().match(/^(\d{1,2}):(\d{1,2})$/);
    if (match) {
      const h = match[1].padStart(2, '0');
      const m = match[2].padStart(2, '0');
      return `${h}:${m}`;
    }
    return value.trim();
  }
  return value; // números u otros: se devuelven tal cual
}

// Convierte "HH:mm" (o Date) a minutos desde medianoche. Devuelve null si no es válido.
function timeToMinutes(value) {
  const str = formatTime(value);
  if (typeof str !== 'string') return null;
  const parts = str.split(':');
  if (parts.length !== 2) return null;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(m)) return null;
  return h * 60 + m;
}

// Convierte minutos desde medianoche a "HH:mm".
function minutesToTime(minutes) {
  const h = Math.floor(minutes / 60).toString().padStart(2, '0');
  const m = (minutes % 60).toString().padStart(2, '0');
  return `${h}:${m}`;
}

// Normaliza el nombre del día a la forma usada en la app.
function normalizeDay(value) {
  const days = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes"];
  const clean = s => String(s || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const input = clean(value);
  return days.find(d => clean(d) === input) || String(value || "").trim();
}

function getAllTeachers(ss, includeMeta) {
  const sheet = ss.getSheetByName(SHEET_NAMES.TEACHERS);
  const data = sheet.getDataRange().getValues();
  const headers = data[2]; // Encabezados en fila 3 (índice 2)

  // Buscar índices o usar fallbacks
  let idxName = headers.findIndex(h => {
    const s = String(h).toLowerCase();
    return s.includes("docente") || s.includes("nombre") || s.includes("profesor");
  });
  if (idxName === -1) idxName = 0; // Fallback: Primera columna

  const idxEmail = headers.findIndex(h => {
    const s = String(h).toLowerCase();
    return s.includes("email") || s.includes("correo") || s.includes("mail");
  });

  const idxCode = headers.findIndex(h => h === "Código" || h === "Codigo");
  const idxMeta = 9; // Col J (índice 9) -> HS no lectivas ajustadas
  const idxGuardias = headers.findIndex(h => String(h).toLowerCase().includes("guardias sem"));
  const idxTutoria = headers.findIndex(h => String(h).toLowerCase().includes("tutoría grupo"));

  if (idxEmail === -1) {
    // Si no encuentra email, retornamos string vacío (o error)
    console.error("No se encontró columna Email en Resumen HS");
    return [];
  }

  // Filtramos filas válidas (que tengan email y nombre) y empezamos en fila 4
  return data.slice(3)
    .filter(r => r[idxEmail] && r[idxName])
    .map(r => {
      const teacher = {
        name: r[idxName],
        email: r[idxEmail],
        code: r[idxCode]
      };
      // Las metas horarias solo las consume la administración (supervisión)
      if (includeMeta) {
        teacher.metas = {
          totalNonTeaching: r[idxMeta],
          guardias: r[idxGuardias],
          tutoria: r[idxTutoria]
        };
      }
      return teacher;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Cuenta las sesiones no lectivas que solapan con clases lectivas
 * (solapamientos excepcionales autorizados por administración).
 * Retorna { email: count } solo para docentes con solapamientos.
 */
function getExceptionalOverlapCounts(ss) {
  const teachersSheet = ss.getSheetByName(SHEET_NAMES.TEACHERS);
  const teachersData = teachersSheet.getDataRange().getValues();
  const headers = teachersData[2]; // Encabezados en fila 3
  const idxEmail = headers.findIndex(h => {
    const s = String(h).toLowerCase();
    return s.includes("email") || s.includes("correo") || s.includes("mail");
  });
  const idxCode = headers.findIndex(h => h === "Código" || h === "Codigo");

  if (idxEmail === -1 || idxCode === -1) return {};

  // Mapa código -> email para cruzar clases con registros
  const codeToEmail = {};
  teachersData.slice(3).forEach(row => {
    if (row[idxEmail] && row[idxCode]) {
      codeToEmail[String(row[idxCode]).trim()] = normalizeEmail(row[idxEmail]);
    }
  });

  // Set de claves de registros: "email|día|inicio"
  const recordsSheet = ss.getSheetByName(SHEET_NAMES.RECORDS);
  const recordsData = recordsSheet.getDataRange().getValues().slice(1);
  const recordKeys = new Set();
  recordsData.forEach(r => {
    if (!r[0]) return;
    recordKeys.add(`${normalizeEmail(r[0])}|${normalizeDay(r[1])}|${formatTime(r[2])}`);
  });

  // Para cada clase lectiva, comprobar si alguno de sus docentes
  // tiene un registro no lectivo en la misma franja
  const classesSheet = ss.getSheetByName(SHEET_NAMES.CLASSES);
  const classesData = classesSheet.getDataRange().getValues().slice(1);
  const counts = {};

  classesData.forEach(row => {
    const codes = splitTeacherCodes(row[3]); // D
    const day = normalizeDay(row[1]);
    const start = formatTime(row[5]);

    codes.forEach(code => {
      const email = codeToEmail[code];
      if (email && recordKeys.has(`${email}|${day}|${start}`)) {
        counts[email] = (counts[email] || 0) + 1;
      }
    });
  });

  return counts;
}

/**
 * Cuenta las sesiones lectivas de todos los docentes
 * Retorna un objeto: { 'CODIGO_DOCENTE': count }
 */
function getAllClassesCount(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.CLASSES);
  const data = sheet.getDataRange().getValues();
  const rows = data.slice(1);
  
  const summary = {};
  
  rows.forEach(row => {
    // Columna D: admite codocencia ("PG, MN"); la sesión cuenta para cada docente
    splitTeacherCodes(row[3]).forEach(code => {
      summary[code] = (summary[code] || 0) + 1;
    });
  });
  
  return summary;
}

/**
 * Endpoint público para la vista global (llamado desde el frontend).
 * La vista global es visible para todo el profesorado autorizado, pero exige
 * que el usuario esté registrado en la app (docente, admin o lector).
 */
function getAllNonTeachingRecords(sessionToken) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  assertAuthorized(ss, PinAuth.getCurrentUserEmail(sessionToken));
  return readAllNonTeachingRecords(ss);
}

/**
 * Lectura interna de todos los registros (sin comprobación de permisos).
 * Solo debe invocarse desde código que ya haya validado el acceso.
 */
function readAllNonTeachingRecords(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.RECORDS);
  const data = sheet.getDataRange().getValues().slice(1); // Skip header

  return data
    .filter(row => row[0]) // Ignorar filas vacías (p. ej. tras borrar el último registro)
    .map(row => ({
      email: row[0],
      day: normalizeDay(row[1]),
      start: formatTime(row[2]),
      end: formatTime(row[3]),
      type: row[4],
      group: row[5],
      notes: row[6] || ""
    }));
}

/**
 * Obtiene la última modificación registrada en la hoja de Auditoría para un docente.
 */
function getLastUpdateForUser(ss, targetEmail) {
  const sheet = ss.getSheetByName(SHEET_NAMES.AUDIT);
  if (!sheet) return null;

  const data = sheet.getDataRange().getValues();
  if (data.length <= 1) return null; // Solo cabecera

  // Buscamos de abajo hacia arriba (más reciente primero)
  // Estructura: A:Timestamp, B:Actor, C:Rol, D:Objetivo, E:Acción, F:Slot, G:Tipo...
  // Los accesos con PIN también apuntan al email en "Objetivo", pero no son
  // modificaciones de horario. Se identifican por Acción (Tipo queda vacío).
  // Se mantiene la comprobación de Tipo = ACCESO por filas antiguas.
  const normalizedTarget = normalizeEmail(targetEmail);
  for (let i = data.length - 1; i >= 1; i--) {
    const row = data[i];
    const type = String(row[6] || "").trim().toUpperCase();
    const action = String(row[4] || "").trim().toUpperCase();
    const isAccessLog = type === "ACCESO" || action.indexOf("LOGIN_PIN") === 0 || action === "LOGOUT";
    if (!isAccessLog && normalizeEmail(row[3]) === normalizedTarget) {
      return {
        timestamp: row[0] instanceof Date ? row[0].toISOString() : row[0],
        actor: row[1]
      };
    }
  }

  return null;
}
