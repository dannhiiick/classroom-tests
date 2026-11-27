const app = document.querySelector("#app");
const teacherTokenKey = "classroom.teacherToken";
const studentTokenKey = "classroom.studentToken";
const studentHiddenAtKey = "classroom.studentHiddenAt";
const studentOfflineKey = "classroom.studentOffline";
const studentWarningReportedKey = "classroom.studentWarningReported";
const longInterruptionWarningMs = 60_000;
let teacherSocket;
let examCodeTimer;
let countdownTimer;
let questions = [];
let studentSubmitted = false;
let showStudentsByGroup = false;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || "Не удалось выполнить запрос.");
    error.status = response.status;
    throw error;
  }
  return result;
}

function showError(container, message) {
  let box = container.querySelector(".error");
  if (!box) {
    box = document.createElement("div");
    box.className = "error";
    container.append(box);
  }
  box.textContent = message;
}

function renderHome() {
  app.innerHTML = `
    <section class="intro">
      <div class="eyebrow">Платформа для класса</div>
      <h1>Тестирование без лишних сложностей.</h1>
      <p>Учитель запускает тест и показывает QR-код. Ученики подключаются с телефона, а результаты и события отображаются у учителя.</p>
    </section>
    <section class="role-grid">
      <article class="card role-card">
        <div class="eyebrow">Для преподавателя</div><h2>Панель учителя</h2>
        <p>Создайте тест, откройте доступ и следите за ответами класса.</p>
        <button class="button" id="teacher-entry">Войти по PIN-коду</button>
      </article>
      <article class="card role-card">
        <div class="eyebrow">Для ученика</div><h2>Присоединиться</h2>
        <p>Отсканируйте актуальный QR-код, который показывает учитель.</p>
        <button class="button secondary" id="student-entry">Ввести имя и код</button>
      </article>
    </section>`;
  document.querySelector("#teacher-entry").onclick = renderTeacherLogin;
  document.querySelector("#student-entry").onclick = () => renderStudentJoin(new URLSearchParams(location.search).get("code") || "");
}

function renderTeacherLogin() {
  app.innerHTML = `
    <section class="narrow">
      <div class="eyebrow">Панель учителя</div><h1>Вход по PIN-коду</h1>
      <form class="card" id="teacher-login">
        <label for="pin">PIN учителя</label>
        <input id="pin" inputmode="numeric" autocomplete="current-password" required maxlength="64">
        <div class="form-actions"><button class="button">Войти</button><button type="button" class="button secondary" id="back">Назад</button></div>
      </form>
    </section>`;
  document.querySelector("#back").onclick = renderHome;
  document.querySelector("#teacher-login").onsubmit = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const { token } = await request("/api/teacher/login", {
        method: "POST",
        body: JSON.stringify({ pin: form.elements.pin.value }),
      });
      localStorage.setItem(teacherTokenKey, token);
      renderTeacherDashboard();
    } catch (error) {
      showError(form, error.message);
    }
  };
}

function renderStudentJoin(code = "") {
  app.innerHTML = `
    <section class="narrow">
      <div class="eyebrow">Вход ученика</div><h1>Присоединиться к тесту</h1>
      <form class="card" id="student-join">
        <label for="student-name">Ваше имя</label><input id="student-name" name="name" autocomplete="name" maxlength="80" required>
        <label for="student-group">Группа</label><input id="student-group" name="group" maxlength="40" placeholder="Например: ИТиЗД 25/23">
        ${code
          ? '<input id="join-code" name="code" type="hidden" value="' + escapeHtml(code) + '" required>'
          : '<label for="join-code">Код из QR-ссылки</label><input id="join-code" name="code" required><div class="notice">QR-код обновляется каждые 10 секунд. Если ссылка устарела, отсканируйте новый код.</div>'}
        <div class="form-actions"><button class="button">Начать тест</button><button type="button" class="button secondary" id="back">Назад</button></div>
      </form>
    </section>`;
  document.querySelector("#back").onclick = renderHome;
  document.querySelector("#student-join").onsubmit = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const result = await request("/api/student/join", {
        method: "POST",
        body: JSON.stringify({ name: form.elements.name.value, group: form.elements.group.value, code: form.elements.code.value }),
      });
      localStorage.setItem(studentTokenKey, result.token);
      history.replaceState(null, "", "/");
      renderStudentTest(result.exam, result.autoAnswers);
    } catch (error) {
      showError(form, error.message);
    }
  };
}

function renderQuestionEditor() {
  return questions.map((question, index) => `
    <div class="question-editor">
      <div class="toolbar"><h3>Вопрос ${index + 1}</h3><button type="button" class="button danger remove-question" data-index="${index}">Удалить</button></div>
      <div>${escapeHtml(question.prompt)}</div>
      <div class="muted">${question.options.map(escapeHtml).join(" · ")} — правильный: ${escapeHtml(question.options[question.correctIndex])}</div>
    </div>`).join("");
}

function connectTeacherSocket(token) {
  if (teacherSocket) teacherSocket.disconnect();
  teacherSocket = io({ auth: { token } });
  teacherSocket.on("teacher:update", renderTeacherState);
  teacherSocket.on("connect_error", () => {
    localStorage.removeItem(teacherTokenKey);
    renderTeacherLogin();
  });
}

function renderTeacherDashboard() {
  const token = localStorage.getItem(teacherTokenKey);
  if (!token) return renderTeacherLogin();
  app.innerHTML = `
    <div class="toolbar"><div><div class="eyebrow">Панель учителя</div><h1>Ваш класс</h1></div>
      <div class="toolbar-actions"><button class="button secondary" id="logout">Выйти</button></div></div>
    <div id="teacher-content"><div class="card empty">Загружаем данные…</div></div>`;
  document.querySelector("#logout").onclick = () => {
    localStorage.removeItem(teacherTokenKey);
    if (teacherSocket) teacherSocket.disconnect();
    renderHome();
  };
  connectTeacherSocket(token);
  request("/api/teacher/state", { headers: { Authorization: `Bearer ${token}` } })
    .then(renderTeacherState)
    .catch(() => {
      localStorage.removeItem(teacherTokenKey);
      renderTeacherLogin();
    });
}

function renderTeacherState(state) {
  clearTimeout(examCodeTimer);
  clearInterval(countdownTimer);
  const content = document.querySelector("#teacher-content");
  if (!content) return;
  if (!state.exam) {
    content.innerHTML = `
      <div class="grid">
        <section class="card">
          <h2>Создать тест</h2><p>Добавьте вопросы с вариантами ответа. Результат рассчитывается автоматически в процентах.</p>
          <form id="create-exam">
            <label for="exam-title">Название теста</label><input id="exam-title" maxlength="120" required>
            <div class="question-form import-form">
              <label for="exam-import">Вставить вопросы одним блоком</label>
              <textarea id="exam-import" class="import-textarea" placeholder="<question> Текст вопроса&#10;<variant>Правильный вариант&#10;<variant>Второй вариант&#10;&#10;<question> Следующий вопрос&#10;<variant>Правильный вариант&#10;<variant>Второй вариант"></textarea>
              <div class="notice">Первый вариант после каждого вопроса считается правильным.</div>
              <div class="form-actions"><button class="button secondary" type="button" id="import-questions">Импортировать вопросы</button></div>
            </div>
            <div class="question-form">
              <label for="question-prompt">Вопрос</label><input id="question-prompt" maxlength="500">
              <label for="question-options">Варианты ответа (каждый с новой строки)</label><textarea id="question-options" placeholder="Первый вариант&#10;Второй вариант"></textarea>
              <div class="inline-fields"><div><label for="correct-answer">Номер правильного ответа</label><input id="correct-answer" type="number" min="1" max="8" value="1"></div><div class="form-actions"><button class="button secondary" type="button" id="add-question">Добавить вопрос</button></div></div>
            </div>
            <div id="question-list">${renderQuestionEditor()}</div>
            <div class="form-actions"><button class="button">Создать и открыть тест</button></div>
          </form>
        </section>
        <section class="card"><h2>Подключение класса</h2><p>После запуска появится QR-код, действительный 10 секунд. Уже подключившиеся ученики продолжат тест.</p></section>
      </div>`;
    document.querySelector("#add-question").onclick = addQuestion;
    document.querySelector("#import-questions").onclick = importQuestions;
    document.querySelector("#question-list").onclick = (event) => {
      const button = event.target.closest(".remove-question");
      if (!button) return;
      questions.splice(Number(button.dataset.index), 1);
      document.querySelector("#question-list").innerHTML = renderQuestionEditor();
    };
    document.querySelector("#create-exam").onsubmit = async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      if (questions.length === 0) return showError(form, "Добавьте хотя бы один вопрос.");
      try {
        await request("/api/teacher/exams", {
          method: "POST",
          headers: { Authorization: `Bearer ${localStorage.getItem(teacherTokenKey)}` },
          body: JSON.stringify({ title: form.elements["exam-title"].value, questions }),
        });
        questions = [];
      } catch (error) {
        showError(form, error.message);
      }
    };
    return;
  }

  const exam = state.exam;
  content.innerHTML = `
    <div class="grid">
      <section class="card">
        <div class="eyebrow">${exam.active ? "Тест открыт" : "Тест закрыт"}</div><h2>${escapeHtml(exam.title)}</h2>
        ${exam.active ? `
          <div class="qr-layout">
            <img class="qr-image" id="qr" alt="Актуальный QR-код для входа">
            <div><div class="countdown" id="countdown">10</div><div class="muted">секунд до обновления кода</div><p>Код с экрана телефона ученика должен быть отсканирован до его обновления.</p></div>
          </div>
          <div class="form-actions"><button class="button danger" id="stop-exam">Завершить тест</button></div>
        ` : '<div class="notice">Доступ для новых учеников закрыт. Создание следующего теста заменит этот тест и его результаты.</div><div class="form-actions"><button class="button" id="new-exam">Создать новый тест</button></div>'}
        <div class="muted">${exam.questions.length} вопросов</div>
      </section>
      <section class="card"><div class="toolbar"><h2>Ученики <span id="student-count">(${state.students.length})</span></h2><button type="button" class="button secondary" id="toggle-groups">${showStudentsByGroup ? "Показать всех" : "По группам"}</button></div><div id="students-list">${renderStudentList(state.students, showStudentsByGroup)}</div></section>
    </div>`;
  document.querySelector("#toggle-groups").onclick = () => {
    showStudentsByGroup = !showStudentsByGroup;
    document.querySelector("#toggle-groups").textContent = showStudentsByGroup ? "Показать всех" : "По группам";
    document.querySelector("#students-list").innerHTML = renderStudentList(state.students, showStudentsByGroup);
  };
  if (exam.active) {
    loadTeacherCode();
    document.querySelector("#stop-exam").onclick = async () => {
      try {
        await request("/api/teacher/exam/stop", {
          method: "POST",
          headers: { Authorization: `Bearer ${localStorage.getItem(teacherTokenKey)}` },
        });
      } catch (error) {
        showError(content, error.message);
      }
    };
  } else {
    document.querySelector("#new-exam").onclick = () => renderTeacherState({ exam: null, students: [] });
  }
}

function addQuestion() {
  const prompt = document.querySelector("#question-prompt").value.trim();
  const options = document.querySelector("#question-options").value.split("\n").map((item) => item.trim()).filter(Boolean);
  const correctIndex = Number(document.querySelector("#correct-answer").value) - 1;
  const form = document.querySelector("#create-exam");
  if (!prompt || options.length < 2 || !Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) {
    return showError(form, "Введите вопрос, минимум два варианта и номер правильного ответа.");
  }
  questions.push({ prompt, options, correctIndex });
  document.querySelector("#question-prompt").value = "";
  document.querySelector("#question-options").value = "";
  document.querySelector("#question-list").innerHTML = renderQuestionEditor();
}

function importQuestions() {
  const text = document.querySelector("#exam-import").value;
  const blocks = text.split(/<question>\s*/i).slice(1);
  const imported = [];
  for (const block of blocks) {
    const parts = block.split(/<variant>\s*/i);
    const prompt = parts.shift()?.trim();
    const options = parts.map((option) => option.trim()).filter(Boolean).slice(0, 8);
    if (!prompt || prompt.length > 500 || options.length < 2 || options.length > 8 ||
        options.some((option) => option.length > 200)) continue;
    imported.push({ prompt, options, correctIndex: 0 });
  }
  const form = document.querySelector("#create-exam");
  if (!imported.length) return showError(form, "Не удалось найти вопросы. Используйте теги <question> и <variant>.");
  questions.push(...imported);
  document.querySelector("#exam-import").value = "";
  document.querySelector("#question-list").innerHTML = renderQuestionEditor();
  showError(form, `Импортировано вопросов: ${imported.length}. Первый вариант каждого вопроса считается правильным.`);
}

async function loadTeacherCode() {
  const token = localStorage.getItem(teacherTokenKey);
  try {
    const result = await request("/api/teacher/code", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const image = document.querySelector("#qr");
    if (!image) return;
    image.src = result.dataUrl;
    clearTimeout(examCodeTimer);
    clearInterval(countdownTimer);
    const updateCountdown = () => {
      const remaining = Math.max(0, result.expiresAt - Date.now());
      const display = document.querySelector("#countdown");
      if (display) display.textContent = (remaining / 1000).toFixed(1);
    };
    updateCountdown();
    countdownTimer = setInterval(updateCountdown, 100);
    examCodeTimer = setTimeout(loadTeacherCode, Math.max(50, result.expiresAt - Date.now() + 40));
  } catch (error) {
    const content = document.querySelector("#teacher-content");
    if (content) showError(content, error.message);
  }
}

function renderStudentList(students, byGroup = false) {
  if (!students.length) return '<div class="empty">Пока никто не подключился.</div>';
  const renderRow = (student) => {
    const status = student.status === "taking"
      ? ["Выполняет", ""]
      : student.status === "submitted"
        ? [`Завершил · ${student.score}%`, "good"]
        : ["Тест аннулирован · 0 баллов", "bad"];
    const meta = [student.reason, student.warning && `Предупреждение: ${student.warning}`]
      .filter(Boolean)
      .map(escapeHtml)
      .join(" · ");
    return `<div class="student-row"><div><div class="student-name">${escapeHtml(student.name)}</div>
      ${student.group ? `<div class="student-meta">Группа: ${escapeHtml(student.group)}${meta ? ` · ${meta}` : ""}</div>` : meta ? `<div class="student-meta">${meta}</div>` : ""}</div>
      <span class="badge ${status[1]}">${status[0]}</span></div>`;
  };
  if (!byGroup) return students.map(renderRow).join("");
  const groups = new Map();
  for (const student of students) {
    const group = student.group?.trim() || "Без группы";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(student);
  }
  return [...groups.entries()].map(([group, groupStudents]) =>
    `<section class="student-group"><h3>${escapeHtml(group)} <span class="muted">(${groupStudents.length})</span></h3>${groupStudents.map(renderRow).join("")}</section>`
  ).join("");
}

async function renderStudentTest(exam, autoAnswers = null) {
  studentSubmitted = false;
  const token = localStorage.getItem(studentTokenKey);
  const hasAutoAnswers = Array.isArray(autoAnswers) && autoAnswers.length === exam.questions.length;
  const questionMarkup = exam.questions.map((question, index) => `
    <section class="test-question"><h3>${index + 1}. ${escapeHtml(question.prompt)}</h3>
      ${question.options.map((option, optionIndex) => `
        <label class="option"><input type="radio" name="question-${index}" value="${optionIndex}"${autoAnswers?.[index] === optionIndex ? " checked" : ""} required>
          <span>${escapeHtml(option)}</span></label>`).join("")}
    </section>`).join("");
  app.innerHTML = `
    <section class="narrow">
      <div class="eyebrow">Тест ученика</div><h1>${escapeHtml(exam.title)}</h1>
      <form class="card" id="student-test">${hasAutoAnswers ? '<div class="notice">Локальный тестовый режим: правильные ответы автоматически выбраны для проверки.</div>' : ""}${questionMarkup}
        <div class="notice">Переключение вкладки менее чем на минуту может аннулировать попытку. Потеря интернет-соединения или отсутствие страницы более минуты сами по себе не обнуляют результат; после восстановления появится предупреждение.</div>
        <div class="notice" id="connection-notice" hidden></div>
        <div class="form-actions"><button class="button">Отправить ответы</button></div>
      </form>
    </section>`;

  let connectionLost = !navigator.onLine || sessionStorage.getItem(studentOfflineKey) === "true";
  let hiddenAt = Number(sessionStorage.getItem(studentHiddenAtKey)) || 0;
  let hiddenWarningTimer;
  const connectionNotice = document.querySelector("#connection-notice");
  const showConnectionNotice = (message) => {
    connectionNotice.textContent = message;
    connectionNotice.hidden = false;
  };
  const clearInterruption = () => {
    hiddenAt = 0;
    clearTimeout(hiddenWarningTimer);
    sessionStorage.removeItem(studentHiddenAtKey);
    sessionStorage.removeItem(studentOfflineKey);
  };
  const reportConnectionWarning = async (warning) => {
    if (sessionStorage.getItem(studentWarningReportedKey) === "true") return;
    sessionStorage.setItem(studentWarningReportedKey, "true");
    try {
      await request("/api/student/warning", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ warning }),
      });
    } catch (error) {
      sessionStorage.removeItem(studentWarningReportedKey);
      showConnectionNotice(`Связь восстановлена, но предупреждение учителю не отправлено: ${error.message}`);
    }
  };
  const submitViolation = (reason) => {
    if (studentSubmitted) return;
    studentSubmitted = true;
    localStorage.removeItem(studentTokenKey);
    clearInterruption();
    sessionStorage.removeItem(studentWarningReportedKey);
    const body = JSON.stringify({ reason });
    fetch("/api/student/violation", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body,
      keepalive: true,
    }).catch(() => {});
    app.innerHTML = `<section class="narrow card"><div class="eyebrow">Попытка аннулирована</div>
      <h1>Результат — 0 баллов</h1><p>${escapeHtml(reason)}. Учитель получил уведомление.</p></section>`;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("offline", onOffline);
    window.removeEventListener("online", onOnline);
  };
  const onOffline = () => {
    connectionLost = true;
    sessionStorage.setItem(studentOfflineKey, "true");
    sessionStorage.removeItem(studentWarningReportedKey);
    showConnectionNotice("Интернет-соединение потеряно. Попытка не аннулируется автоматически. Не закрывайте и не обновляйте страницу; после восстановления связи появится предупреждение.");
  };
  const onOnline = () => {
    if (!connectionLost && sessionStorage.getItem(studentOfflineKey) !== "true") return;
    connectionLost = false;
    showConnectionNotice("Соединение восстановлено. Продолжайте тест; потеря связи не обнулила результат.");
    void reportConnectionWarning("У ученика временно пропало интернет-соединение; связь восстановилась.");
    if (!document.hidden && !hiddenAt) sessionStorage.removeItem(studentOfflineKey);
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      sessionStorage.setItem(studentHiddenAtKey, String(hiddenAt));
      sessionStorage.removeItem(studentWarningReportedKey);
      clearTimeout(hiddenWarningTimer);
      hiddenWarningTimer = setTimeout(() => {
        if (studentSubmitted || document.visibilityState !== "hidden" || !navigator.onLine) return;
        void reportConnectionWarning("Страница или устройство недоступны более минуты; попытка не аннулирована.");
      }, longInterruptionWarningMs);
      return;
    }
    if (!hiddenAt) return;

    const interruptionDuration = Date.now() - hiddenAt;
    const connectionWasLost = connectionLost || sessionStorage.getItem(studentOfflineKey) === "true" || !navigator.onLine;
    clearInterruption();
    if (connectionWasLost || interruptionDuration >= longInterruptionWarningMs) {
      const warning = connectionWasLost
        ? "У ученика временно пропало интернет-соединение; попытка продолжена после восстановления связи."
        : "Устройство или страница были недоступны более минуты; попытка продолжена без обнуления.";
      showConnectionNotice(warning);
      void reportConnectionWarning(warning);
      connectionLost = false;
      return;
    }
    submitViolation("Ученик свернул страницу или переключил вкладку");
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("offline", onOffline);
  window.addEventListener("online", onOnline);
  if (!navigator.onLine) onOffline();
  else if (connectionLost) onOnline();
  if (document.visibilityState === "visible" && hiddenAt) onVisibilityChange();

  document.querySelector("#student-test").onsubmit = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    studentSubmitted = true;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("offline", onOffline);
    window.removeEventListener("online", onOnline);
    const submitButton = form.querySelector("button[type=submit], button:not([type])");
    if (submitButton) submitButton.disabled = true;
    const answers = exam.questions.map((_question, index) => {
      const selected = document.querySelector(`input[name="question-${index}"]:checked`);
      return selected ? Number(selected.value) : -1;
    });
    try {
      const result = await request("/api/student/submit", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ answers }),
      });
      localStorage.removeItem(studentTokenKey);
      clearInterruption();
      sessionStorage.removeItem(studentWarningReportedKey);
      app.innerHTML = `<section class="narrow card"><div class="eyebrow">Тест завершён</div>
        <h1>Ответы отправлены</h1><div class="score">${result.score}%</div>
        <p>Результат передан учителю.</p></section>`;
    } catch (error) {
      studentSubmitted = false;
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("offline", onOffline);
      window.addEventListener("online", onOnline);
      if (submitButton) submitButton.disabled = false;
      if (!navigator.onLine) onOffline();
      showError(form, error.message);
    }
  };
}

async function resumeStudent() {
  const token = localStorage.getItem(studentTokenKey);
  if (!token) return false;
  try {
    const result = await request("/api/student/exam", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (result.status !== "taking") {
      localStorage.removeItem(studentTokenKey);
      return false;
    }
    renderStudentTest(result.exam, result.autoAnswers);
    return true;
  } catch (error) {
    if (!navigator.onLine || !error.status || error.status >= 500) {
      app.innerHTML = `<section class="narrow card"><div class="eyebrow">Соединение потеряно</div>
        <h1>Тест пока недоступен</h1><div class="notice">Попытка не аннулирована. Подключитесь к интернету, затем нажмите «Повторить» или дождитесь автоматического восстановления.</div>
        <div class="form-actions"><button class="button" id="retry-student-session">Повторить</button></div></section>`;
      const resumeWhenOnline = async () => {
        const resumed = await resumeStudent();
        if (!resumed) renderHome();
      };
      document.querySelector("#retry-student-session").onclick = resumeWhenOnline;
      window.addEventListener("online", resumeWhenOnline, { once: true });
      return true;
    }
    localStorage.removeItem(studentTokenKey);
    return false;
  }
}

(async function init() {
  const code = new URLSearchParams(location.search).get("code");
  if (code) return renderStudentJoin(code);
  if (localStorage.getItem(teacherTokenKey)) return renderTeacherDashboard();
  if (await resumeStudent()) return;
  renderHome();
})();
