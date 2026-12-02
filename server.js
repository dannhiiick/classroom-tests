require("dotenv").config();

const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");
const http = require("node:http");
const QRCode = require("qrcode");
const { Pool } = require("pg");
const { Server } = require("socket.io");
const writeExcelFile = require("write-excel-file/node");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = Number(process.env.PORT) || 3000;
const TEACHER_PIN = process.env.TEACHER_PIN || "123456";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const localAnswerAutofillEnabled = process.env.LOCAL_TEST_AUTOFILL === "true";
const normalizeLocalTestName = (name) => String(name)
  .normalize("NFC")
  .trim()
  .replace(/\s+ИТиЗД\s*25\/23\s*$/iu, "")
  .replace(/\s+/g, " ")
  .toLocaleLowerCase("ru-RU")
  .replace(/ұ/g, "у")
  .replace(/ү/g, "у");
const localTestStudentNames = new Set(
  (process.env.LOCAL_TEST_STUDENT_NAMES || process.env.LOCAL_TEST_STUDENT_NAME || "")
    .split(/[,\n;]+/)
    .map(normalizeLocalTestName)
    .filter(Boolean),
);
const CODE_PERIOD_MS = 10_000;
const CODE_VALIDITY_MS = 2 * 60_000;
const EXAM_QUESTION_COUNT = 40;
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : null;

app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const teacherTokens = new Set();
const students = new Map();
const exams = new Map();
const loginFailures = new Map();
let questionBank = [];
let exam = null;
let stateWriteQueue = Promise.resolve();

if (pool) {
  pool.on("error", (error) => console.error("Unexpected database connection error:", error));
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function cloneState() {
  return {
    questionBank: questionBank.map((question) => ({ ...question, options: [...question.options] })),
    exams: [...exams.values()].map((item) => ({
      ...item,
      questions: item.questions.map((question) => ({ ...question, options: [...question.options] })),
    })),
    exam: exam && {
      ...exam,
      questions: exam.questions.map((question) => ({ ...question, options: [...question.options] })),
    },
    students: new Map([...students].map(([id, student]) => [
      id,
      { ...student, answers: [...student.answers] },
    ])),
  };
}

async function persistState() {
  if (!pool) return;
  const payload = JSON.stringify({
    questionBank,
    exams: [...exams.values()],
    exam,
    students: [...students.values()],
  });
  await pool.query(
    `INSERT INTO classroom_state (id, payload, updated_at)
     VALUES ('main', $1::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
    [payload],
  );
}

function commitState(update) {
  const operation = stateWriteQueue.then(async () => {
    const previous = cloneState();
    update();
    try {
      await persistState();
    } catch (error) {
      questionBank = previous.questionBank;
      exam = previous.exam;
      exams.clear();
      for (const item of previous.exams) exams.set(item.id, item);
      students.clear();
      for (const [id, student] of previous.students) students.set(id, student);
      throw error;
    }
  });
  stateWriteQueue = operation.catch(() => {});
  return operation;
}

async function initializeStore() {
  if (!pool) {
    console.warn("DATABASE_URL is not set; results will be lost when this process restarts.");
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS classroom_state (
      id TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const result = await pool.query("SELECT payload FROM classroom_state WHERE id = 'main'");
  if (!result.rows.length) return;
  const saved = result.rows[0].payload;
  questionBank = Array.isArray(saved.questionBank) ? saved.questionBank : [];
  exam = saved.exam || null;
  exams.clear();
  for (const item of saved.exams || []) exams.set(item.id, item);
  if (exam && !exams.has(exam.id)) exams.set(exam.id, exam);
  students.clear();
  for (const student of saved.students || []) {
    students.set(student.id, student);
  }
  console.log("Restored classroom test state from the database.");
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function teacherAuth(req, res, next) {
  const token = req.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || !teacherTokens.has(token)) {
    return res.status(401).json({ error: "Войдите как учитель." });
  }
  next();
}

function studentAuth(req, res, next) {
  const token = req.get("authorization")?.replace(/^Bearer\s+/i, "");
  const tokenHash = token ? hashToken(token) : "";
  const student = [...students.values()].find((item) => safeEqual(item.tokenHash || "", tokenHash));
  if (!student) {
    return res.status(401).json({ error: "Сессия ученика не найдена. Отсканируйте актуальный QR-код." });
  }
  req.student = student;
  next();
}

function getCode(examId, time = Date.now()) {
  const window = Math.floor(time / CODE_PERIOD_MS);
  return crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(`${examId}:${window}`)
    .digest("base64url")
    .slice(0, 20);
}

function isValidJoinCode(examId, code, time = Date.now()) {
  const currentWindow = Math.floor(time / CODE_PERIOD_MS);
  const validWindows = Math.ceil(CODE_VALIDITY_MS / CODE_PERIOD_MS) + 1;
  let valid = false;
  for (let offset = 0; offset < validWindows; offset += 1) {
    const expected = getCode(examId, (currentWindow - offset) * CODE_PERIOD_MS);
    valid = safeEqual(code, expected) || valid;
  }
  return valid;
}

function publicExam(examRecord = exam) {
  if (!examRecord) return null;
  return {
    id: examRecord.id,
    title: examRecord.title,
    questionCount: EXAM_QUESTION_COUNT,
    startedAt: examRecord.startedAt,
    active: examRecord.active,
  };
}

function shuffledIndices(length, seed) {
  const indices = Array.from({ length }, (_, index) => index);
  let value = crypto.createHash("sha256").update(seed).digest();
  for (let index = indices.length - 1; index > 0; index -= 1) {
    const offset = index % value.length;
    value = crypto.createHash("sha256").update(value).digest();
    const random = value.readUInt32BE(offset % (value.length - 3));
    const swapIndex = random % (index + 1);
    [indices[index], indices[swapIndex]] = [indices[swapIndex], indices[index]];
  }
  return indices;
}

function createExamLayout(studentId, examRecord = exam) {
  if (!examRecord) return null;
  const questionIndices = randomQuestionIndices(
    examRecord.questions.length,
    Math.min(EXAM_QUESTION_COUNT, examRecord.questions.length),
  );
  return {
    questionIndices,
    questionOrder: shuffledIndices(questionIndices.length, `${studentId}:questions`),
    optionOrders: questionIndices.map((questionIndex, index) =>
      shuffledIndices(examRecord.questions[questionIndex].options.length, `${studentId}:options:${index}`)),
  };
}

function personalizedExam(student) {
  const examRecord = exams.get(student.examId) || exam;
  if (!examRecord) return null;
  const layout = student.examLayout || createExamLayout(student.id, examRecord);
  if (!layout) return null;
  return {
    id: examRecord.id,
    title: examRecord.title,
    questions: layout.questionOrder.map((questionPosition) => {
      const questionIndex = layout.questionIndices
        ? layout.questionIndices[questionPosition]
        : questionPosition;
      const question = examRecord.questions[questionIndex];
      const optionOrderIndex = layout.questionIndices ? questionPosition : questionIndex;
      return {
        prompt: question.prompt,
        options: layout.optionOrders[optionOrderIndex].map((optionIndex) => question.options[optionIndex]),
      };
    }),
    startedAt: examRecord.startedAt,
    active: examRecord.active,
  };
}

function localTestAnswers(student) {
  const studentName = student.name;
  const examRecord = exams.get(student.examId) || exam;
  if (!localAnswerAutofillEnabled || localTestStudentNames.size === 0 || !examRecord) return null;
  if (!localTestStudentNames.has(normalizeLocalTestName(studentName))) return null;
  const layout = student.examLayout || createExamLayout(student.id, examRecord);
  if (!layout) return null;
  return layout.questionOrder.map((questionPosition) => {
    const questionIndex = layout.questionIndices
      ? layout.questionIndices[questionPosition]
      : questionPosition;
    const correctOptionIndex = examRecord.questions[questionIndex].correctIndex;
    const optionOrderIndex = layout.questionIndices ? questionPosition : questionIndex;
    return layout.optionOrders[optionOrderIndex].indexOf(correctOptionIndex);
  });
}

function teacherState() {
  return {
    questionBank: questionBank.map(({ prompt, options, correctIndex }) => ({ prompt, options, correctIndex })),
    exam: publicExam(),
    students: exam
      ? [...students.values()]
          .filter((student) => student.examId === exam.id)
          .map(({ id, name, group, status, score, reason, warning, submittedAt }) => ({
            id, name, group, status, score, reason, warning, submittedAt,
          }))
      : [],
    exams: [...exams.values()].map((examRecord) => ({
      ...publicExam(examRecord),
      students: [...students.values()]
        .filter((student) => student.examId === examRecord.id)
        .map(({ id, name, group, status, score, reason, warning, submittedAt }) => ({
          id, name, group, status, score, reason, warning, submittedAt,
        })),
    })),
  };
}

function notifyTeacher() {
  io.to("teachers").emit("teacher:update", teacherState());
}

function reportStorageError(res, error) {
  console.error("Failed to persist classroom state:", error);
  return res.status(503).json({ error: "Не удалось сохранить данные. Проверьте подключение базы и попробуйте ещё раз." });
}

function validateQuestions(questions) {
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 200) {
    return { error: "Добавьте от 1 до 200 вопросов в банк." };
  }
  const validatedQuestions = [];
  for (const question of questions) {
    const prompt = String(question?.prompt || "").trim();
    const options = Array.isArray(question?.options)
      ? question.options.map((option) => String(option).trim()).filter(Boolean)
      : [];
    const correctIndex = Number(question?.correctIndex);
    if (!prompt || prompt.length > 500 || options.length < 2 || options.length > 8 ||
        options.some((option) => option.length > 200) ||
        !Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) {
      return { error: "Проверьте формулировки, варианты и правильные ответы." };
    }
    validatedQuestions.push({ prompt, options, correctIndex });
  }
  return { questions: validatedQuestions };
}

function randomQuestionIndices(length, count) {
  const indices = Array.from({ length }, (_, index) => index);
  for (let index = indices.length - 1; index > 0; index -= 1) {
    const swapIndex = crypto.randomInt(index + 1);
    [indices[index], indices[swapIndex]] = [indices[swapIndex], indices[index]];
  }
  return indices.slice(0, count);
}

app.post("/api/teacher/login", (req, res) => {
  const ip = req.ip;
  const now = Date.now();
  const attempts = loginFailures.get(ip) || { count: 0, until: 0 };
  if (attempts.until > now) {
    return res.status(429).json({ error: "Слишком много попыток. Попробуйте через несколько минут." });
  }

  if (!safeEqual(req.body?.pin || "", TEACHER_PIN)) {
    attempts.count += 1;
    if (attempts.count >= 8) {
      attempts.count = 0;
      attempts.until = now + 5 * 60_000;
    }
    loginFailures.set(ip, attempts);
    return res.status(401).json({ error: "Неверный PIN учителя." });
  }

  loginFailures.delete(ip);
  const token = crypto.randomBytes(32).toString("base64url");
  teacherTokens.add(token);
  res.json({ token });
});

app.get("/api/teacher/state", teacherAuth, (_req, res) => {
  res.json(teacherState());
});

app.get("/api/teacher/exams/:examId/results.xlsx", teacherAuth, async (req, res) => {
  const examRecord = exams.get(req.params.examId);
  if (!examRecord) {
    return res.status(404).json({ error: "Тест не найден." });
  }

  try {
    const examStudents = [...students.values()]
      .filter((student) => student.examId === examRecord.id)
      .sort((left, right) => left.name.localeCompare(right.name, "ru"));
    const headerStyle = {
      fontWeight: "bold",
      textColor: "#FFFFFF",
      backgroundColor: "#5148ED",
      align: "center",
      alignVertical: "center",
      height: 28,
    };
    const labelStyle = { fontWeight: "bold", textColor: "#172033" };
    const sheetData = [
      [{ value: examRecord.title, columnSpan: 6, fontWeight: "bold", fontSize: 16, textColor: "#172033", height: 30 }, null, null, null, null, null],
      [{ value: "Статус теста", ...labelStyle }, examRecord.active ? "Открыт" : "Закрыт"],
      [
        { value: "Вопросов на ученика", ...labelStyle },
        Math.min(EXAM_QUESTION_COUNT, examRecord.questions.length),
        { value: "Учеников", ...labelStyle },
        examStudents.length,
        { value: "Сформировано", ...labelStyle },
        { value: new Date(), type: Date, format: "dd.mm.yyyy hh:mm" },
      ],
      [null, null, null, null, null, null],
      [
        "Ученик", "Группа", "Статус", "Результат, %", "Отправлено", "Причина / предупреждение",
      ].map((value) => ({ value, ...headerStyle })),
      ...examStudents.map((student, index) => {
        const rowStyle = index % 2 === 0 ? { backgroundColor: "#F3F5FA" } : {};
        const cell = (value, options = {}) => ({ value, ...rowStyle, ...options });
        return [
          cell(student.name),
          cell(student.group || ""),
          cell(student.status === "submitted"
            ? "Завершил"
            : student.status === "disqualified"
              ? "Аннулирован"
              : "В процессе"),
          student.score == null
            ? cell("")
            : cell(student.score, { type: Number, format: '0"%"' }),
          student.submittedAt
            ? cell(new Date(student.submittedAt), { type: Date, format: "dd.mm.yyyy hh:mm" })
            : cell(""),
          cell([student.reason, student.warning && `Предупреждение: ${student.warning}`]
            .filter(Boolean)
            .join(" · ")),
        ];
      }),
    ];
    const file = await writeExcelFile(sheetData, {
      sheet: "Результаты",
      columns: [
        { width: 28 }, { width: 22 }, { width: 18 },
        { width: 16 }, { width: 22 }, { width: 48 },
      ],
      stickyRowsCount: 5,
      showGridLines: false,
    }, {
      fontFamily: "Arial",
      fontSize: 11,
    });
    const buffer = await file.toBuffer();
    const filename = examRecord.title
      .trim()
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
      .replace(/[. ]+$/g, "")
      .slice(0, 100) || "Результаты";
    const safeFilename = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(filename)
      ? `_${filename}`
      : filename;
    const encodedFilename = encodeURIComponent(`${safeFilename}.xlsx`)
      .replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    res
      .status(200)
      .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .set("Content-Disposition", `attachment; filename="results.xlsx"; filename*=UTF-8''${encodedFilename}`)
      .set("Cache-Control", "no-store")
      .send(buffer);
  } catch (error) {
    console.error("Failed to export classroom results:", error);
    res.status(500).json({ error: "Не удалось подготовить Excel-файл. Попробуйте ещё раз." });
  }
});

app.post("/api/teacher/question-bank", teacherAuth, async (req, res) => {
  const result = validateQuestions(req.body?.questions);
  if (result.error) return res.status(400).json({ error: result.error });
  try {
    await commitState(() => { questionBank = result.questions; });
  } catch (error) {
    return reportStorageError(res, error);
  }
  notifyTeacher();
  res.json({ count: questionBank.length });
});

app.post("/api/teacher/exams", teacherAuth, async (req, res) => {
  const title = String(req.body?.title || "").trim();
  if (!title || title.length > 120) {
    return res.status(400).json({ error: "Добавьте название теста (до 120 символов)." });
  }
  if (questionBank.length < EXAM_QUESTION_COUNT) {
    return res.status(400).json({ error: `Сначала сохраните в банк минимум ${EXAM_QUESTION_COUNT} вопросов.` });
  }

  try {
    await commitState(() => {
      exam = {
        id: crypto.randomUUID(),
        title,
        questions: questionBank.map((question) => ({ ...question, options: [...question.options] })),
        startedAt: Date.now(),
        active: true,
      };
      exams.set(exam.id, exam);
    });
  } catch (error) {
    return reportStorageError(res, error);
  }
  notifyTeacher();
  res.status(201).json({ exam: publicExam() });
});

app.post("/api/teacher/exam/stop", teacherAuth, async (req, res) => {
  const examId = String(req.body?.examId || exam?.id || "");
  const examRecord = exams.get(examId);
  if (!examRecord || !examRecord.active) {
    return res.status(409).json({ error: "Активного теста нет." });
  }
  try {
    await commitState(() => { examRecord.active = false; });
  } catch (error) {
    return reportStorageError(res, error);
  }
  notifyTeacher();
  res.json({ ok: true });
});

app.post("/api/teacher/exam/reset", teacherAuth, async (req, res) => {
  const examId = String(req.body?.examId || "");
  try {
    await commitState(() => {
      if (examId) {
        exams.delete(examId);
        for (const [id, student] of students) {
          if (student.examId === examId) students.delete(id);
        }
        if (exam?.id === examId) {
          exam = [...exams.values()].find((item) => item.active) || [...exams.values()].at(-1) || null;
        }
      } else {
        exam = null;
        exams.clear();
        students.clear();
      }
    });
  } catch (error) {
    return reportStorageError(res, error);
  }
  notifyTeacher();
  res.json({ ok: true });
});

app.get("/api/teacher/code", teacherAuth, async (req, res) => {
  const examId = String(req.query.examId || exam?.id || "");
  const examRecord = exams.get(examId);
  if (!examRecord || !examRecord.active) {
    return res.status(409).json({ error: "Сначала откройте тест." });
  }
  const now = Date.now();
  const code = getCode(examRecord.id, now);
  const joinUrl = new URL("/", `${req.protocol}://${req.get("host")}`);
  joinUrl.searchParams.set("code", code);
  const dataUrl = await QRCode.toDataURL(joinUrl.toString(), { margin: 1, width: 240 });
  res.json({
    dataUrl,
    expiresAt: (Math.floor(now / CODE_PERIOD_MS) + 1) * CODE_PERIOD_MS,
  });
});

app.post("/api/student/join", async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const group = String(req.body?.group || "").trim();
  const code = String(req.body?.code || "");
  const examRecord = [...exams.values()].find((item) => item.active && isValidJoinCode(item.id, code));
  if (!examRecord) {
    if (![...exams.values()].some((item) => item.active)) {
      return res.status(410).json({ error: "Сейчас нет открытого теста." });
    }
    return res.status(410).json({ error: "QR-код устарел. Отсканируйте новый код у учителя." });
  }
  if (!name || name.length > 80) {
    return res.status(400).json({ error: "Укажите имя (до 80 символов)." });
  }
  if (group.length > 40) {
    return res.status(400).json({ error: "Название группы не должно превышать 40 символов." });
  }

  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString("base64url");
  const student = {
    id,
    name,
    group,
    tokenHash: hashToken(token),
    examId: examRecord.id,
    status: "taking",
    score: null,
    reason: null,
    warning: null,
    answers: [],
    submittedAt: null,
  };
  student.examLayout = createExamLayout(id, examRecord);
  try {
    await commitState(() => students.set(id, student));
  } catch (error) {
    return reportStorageError(res, error);
  }
  notifyTeacher();
  const autoAnswers = localTestAnswers(student);
  res.status(201).json({
    token,
    exam: personalizedExam(student),
    ...(autoAnswers ? { autoAnswers } : {}),
  });
});

app.get("/api/student/exam", studentAuth, (req, res) => {
  const examRecord = exams.get(req.student.examId);
  if (!examRecord) {
    return res.status(410).json({ error: "Этот тест больше недоступен." });
  }
  if (!examRecord.active && req.student.status === "taking") {
    return res.status(410).json({ error: "Учитель закрыл тест." });
  }
  const autoAnswers = localTestAnswers(req.student);
  res.json({
    exam: personalizedExam(req.student),
    status: req.student.status,
    score: req.student.score,
    reason: req.student.reason,
    ...(autoAnswers ? { autoAnswers } : {}),
  });
});

app.post("/api/student/submit", studentAuth, async (req, res) => {
  const student = req.student;
  const examRecord = exams.get(student.examId);
  if (!examRecord || !examRecord.active || student.status !== "taking") {
    return res.status(409).json({ error: "Этот тест уже закрыт или отправлен." });
  }
  const answers = req.body?.answers;
  const layout = student.examLayout;
  const personalizedQuestionCount = layout ? layout.questionOrder.length : examRecord.questions.length;
  if (!Array.isArray(answers) || answers.length !== personalizedQuestionCount ||
      answers.some((answer, displayIndex) => {
        if (!Number.isInteger(answer) || answer < 0) return true;
        if (!layout) return answer >= examRecord.questions[displayIndex].options.length;
        const questionPosition = layout.questionOrder[displayIndex];
        const questionIndex = layout.questionIndices
          ? layout.questionIndices[questionPosition]
          : questionPosition;
        return answer >= examRecord.questions[questionIndex].options.length;
      })) {
    return res.status(400).json({ error: "Ответьте на все вопросы перед отправкой." });
  }
  const originalAnswers = layout
    ? answers.map((displayOptionIndex, displayQuestionIndex) => {
        const questionPosition = layout.questionOrder[displayQuestionIndex];
        const questionIndex = layout.questionIndices
          ? layout.questionIndices[questionPosition]
          : questionPosition;
        const optionOrderIndex = layout.questionIndices ? questionPosition : questionIndex;
        return layout.optionOrders[optionOrderIndex][displayOptionIndex];
      })
    : answers;
  const score = Math.round(
    (originalAnswers.filter((answer, displayIndex) => {
      const questionPosition = layout ? layout.questionOrder[displayIndex] : displayIndex;
      const questionIndex = layout
        ? layout.questionIndices
          ? layout.questionIndices[questionPosition]
          : questionPosition
        : displayIndex;
      return answer === examRecord.questions[questionIndex].correctIndex;
    }).length / personalizedQuestionCount) * 100,
  );
  try {
    await commitState(() => {
      student.answers = answers;
      student.score = score;
      student.status = "submitted";
      student.submittedAt = Date.now();
    });
  } catch (error) {
    return reportStorageError(res, error);
  }
  notifyTeacher();
  res.json({ score });
});

app.post("/api/student/violation", studentAuth, async (req, res) => {
  const student = req.student;
  const examRecord = exams.get(student.examId);
  if (!examRecord || student.status !== "taking") {
    return res.json({ ok: true });
  }
  const reason = String(req.body?.reason || "Ученик свернул страницу или переключил вкладку").slice(0, 160);
  try {
    await commitState(() => {
      student.status = "disqualified";
      student.score = 0;
      student.reason = reason;
      student.answers = [];
      student.submittedAt = Date.now();
    });
  } catch (error) {
    return reportStorageError(res, error);
  }
  notifyTeacher();
  res.json({ ok: true });
});

app.post("/api/student/warning", studentAuth, async (req, res) => {
  const student = req.student;
  const examRecord = exams.get(student.examId);
  if (!examRecord || student.status !== "taking") {
    return res.json({ ok: true });
  }
  const warning = String(req.body?.warning || "").trim().slice(0, 160);
  if (!warning) {
    return res.status(400).json({ error: "Укажите причину предупреждения." });
  }
  try {
    await commitState(() => {
      student.warning = warning;
      student.warningAt = Date.now();
    });
  } catch (error) {
    return reportStorageError(res, error);
  }
  notifyTeacher();
  res.json({ ok: true });
});

io.use((socket, next) => {
  if (teacherTokens.has(socket.handshake.auth?.token)) return next();
  next(new Error("Не авторизован"));
});

io.on("connection", (socket) => {
  socket.join("teachers");
  socket.emit("teacher:update", teacherState());
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

async function start() {
  try {
    if (process.env.LOCAL_TEST_AUTOFILL === "true" && localTestStudentNames.size === 0) {
      console.warn("Local test answer autofill is enabled but no student names are configured.");
    }
    await initializeStore();
    if (localAnswerAutofillEnabled && localTestStudentNames.size > 0) {
      console.warn(`Local test answer autofill is enabled for ${localTestStudentNames.size} configured student name(s).`);
    }
    server.listen(PORT, () => {
      console.log(`Classroom Tests is listening on port ${PORT}`);
    });
  } catch (error) {
    console.error("Could not initialize persistent storage:", error);
    if (pool) await pool.end();
    process.exitCode = 1;
  }
}

start();
