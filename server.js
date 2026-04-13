require("dotenv").config();
const express = require("express");
const multer = require("multer");
const pdfParse = require("pdf-parse");
const fetch = require("node-fetch");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ─── In-Memory Store ──────────────────────────────────────────────────────────
const users = new Map();
const sessions = new Map();
const attempts = new Map();
const loginAttempts = new Map();

// Seed users
function seedUser(name, email, password, role) {
  users.set(email, {
    id: crypto.randomUUID(),
    name, email,
    passwordHash: hashPassword(password),
    role,
    createdAt: new Date().toISOString(),
  });
  attempts.set(email, []);
}
seedUser("Admin", "admin@flashgen.com", "admin123", "admin");
seedUser("John Doe", "john.doe@example.com", "password123", "user");

// ─── Helpers ──────────────────────────────────────────────────────────────────
function hashPassword(plain) {
  return crypto.createHash("sha256").update(plain + "flashgen_salt").digest("hex");
}
function generateToken() {
  return crypto.randomBytes(48).toString("hex");
}
function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return res.status(401).json({ error: "Unauthorized" });
  const token = auth.slice(7);
  const email = sessions.get(token);
  if (!email) return res.status(401).json({ error: "Invalid or expired token" });
  req.user = users.get(email);
  req.token = token;
  next();
}

// ─── Groq AI (FREE) ───────────────────────────────────────────────────────────
async function callGroq(prompt) {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: "llama3-8b-8192",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.7,
      max_tokens: 4000,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error("Groq API error: " + err);
  }

  const data = await res.json();
  return data.choices[0].message.content.trim();
}

// ─── Auth Routes ──────────────────────────────────────────────────────────────
app.post("/api/auth/register", (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: "All fields required" });
  if (users.has(email)) return res.status(409).json({ error: "Email already registered" });
  if (password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });

  const user = {
    id: crypto.randomUUID(), name, email,
    passwordHash: hashPassword(password),
    role: "user", createdAt: new Date().toISOString(),
  };
  users.set(email, user);
  attempts.set(email, []);

  const token = generateToken();
  sessions.set(token, email);
  res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
});

app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: "Email and password required" });

  const la = loginAttempts.get(email) || { count: 0, lockedUntil: null };
  if (la.lockedUntil && new Date() < new Date(la.lockedUntil)) {
    const wait = Math.ceil((new Date(la.lockedUntil) - Date.now()) / 1000);
    return res.status(429).json({ error: `Too many attempts. Try again in ${wait}s.` });
  }

  const user = users.get(email);
  if (!user || user.passwordHash !== hashPassword(password)) {
    la.count = (la.count || 0) + 1;
    if (la.count >= 5) la.lockedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    loginAttempts.set(email, la);
    return res.status(401).json({ error: "Invalid credentials" });
  }

  loginAttempts.delete(email);
  const token = generateToken();
  sessions.set(token, email);
  res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
});

app.post("/api/auth/logout", authMiddleware, (req, res) => {
  sessions.delete(req.token);
  res.json({ message: "Logged out" });
});

app.get("/api/auth/me", authMiddleware, (req, res) => {
  const u = req.user;
  res.json({ id: u.id, name: u.name, email: u.email, role: u.role });
});

// ─── Upload & Quiz Generation ─────────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 },
  fileFilter: (_, file, cb) => {
    file.mimetype === "application/pdf" ? cb(null, true) : cb(new Error("Only PDF files allowed"));
  },
});

app.post("/api/upload", authMiddleware, upload.single("pdf"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No PDF uploaded" });
    const mode = req.body.mode || "flashcard";
    const count = Math.min(20, Math.max(3, parseInt(req.body.count) || 5));

    const data = await pdfParse(req.file.buffer);
    const text = data.text.slice(0, 6000);
    if (text.trim().length < 50) return res.status(400).json({ error: "PDF has too little readable text" });

    let prompt = "";
    if (mode === "flashcard") {
      prompt = `Generate exactly ${count} flashcard Q&A pairs from the text below.
Return ONLY a valid JSON array with no markdown fences, no explanation text.
Each item: {"question": "...", "answer": "...", "explanation": "..."}

TEXT:
${text}`;
    } else if (mode === "mcq") {
      prompt = `Generate exactly ${count} multiple-choice questions from the text below.
Return ONLY a valid JSON array with no markdown fences, no explanation text.
Each item: {"question": "...", "options": ["full text A", "full text B", "full text C", "full text D"], "answer": "full text of correct option", "explanation": "..."}
The "answer" field must be the exact full text of the correct option.

TEXT:
${text}`;
    } else if (mode === "fillblank") {
      prompt = `Generate exactly ${count} fill-in-the-blank questions from the text below.
Return ONLY a valid JSON array with no markdown fences, no explanation text.
Each item: {"question": "Sentence with ___ representing the blank", "answer": "missing word or phrase", "explanation": "..."}

TEXT:
${text}`;
    }

    let raw = await callGroq(prompt);

    // Strip markdown fences
    raw = raw.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```\s*$/i, "").trim();

    // Pull out first JSON array found (handles extra text from model)
    const match = raw.match(/\[[\s\S]*\]/);
    if (!match) throw new Error("AI did not return a valid JSON array");
    const questions = JSON.parse(match[0]);
    if (!Array.isArray(questions) || questions.length === 0) throw new Error("Invalid quiz format from AI");

    res.json({
      quiz: {
        id: crypto.randomUUID(),
        mode, questions,
        pdfName: req.file.originalname,
        createdAt: new Date().toISOString(),
      }
    });
  } catch (err) {
    console.error("Upload error:", err.message);
    if (err.message === "Only PDF files allowed") return res.status(400).json({ error: err.message });
    res.status(500).json({ error: "Failed to generate quiz: " + err.message });
  }
});

// ─── Attempts ─────────────────────────────────────────────────────────────────
app.post("/api/attempts", authMiddleware, (req, res) => {
  const { quizId, mode, pdfName, score, total, timeTaken } = req.body;
  if (score === undefined || !total) return res.status(400).json({ error: "score and total required" });

  const attempt = {
    id: crypto.randomUUID(),
    quizId, mode: mode || "flashcard",
    pdfName: pdfName || "Unknown",
    score, total,
    accuracy: Math.round((score / total) * 100),
    timeTaken: timeTaken || 0,
    createdAt: new Date().toISOString(),
  };

  const list = attempts.get(req.user.email) || [];
  list.unshift(attempt);
  attempts.set(req.user.email, list);
  res.json({ attempt });
});

app.get("/api/attempts", authMiddleware, (req, res) => {
  res.json({ attempts: attempts.get(req.user.email) || [] });
});

// ─── Stats ────────────────────────────────────────────────────────────────────
app.get("/api/stats", authMiddleware, (req, res) => {
  const list = attempts.get(req.user.email) || [];
  if (!list.length) return res.json({ totalQuizzes: 0, averageScore: 0, bestScore: 0, recentAttempts: [] });

  res.json({
    totalQuizzes: list.length,
    averageScore: Math.round(list.reduce((s, a) => s + a.accuracy, 0) / list.length),
    bestScore: Math.max(...list.map(a => a.accuracy)),
    recentAttempts: list.slice(0, 10),
  });
});

// ─── SPA fallback ─────────────────────────────────────────────────────────────
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`\n🚀 FlashGen → http://localhost:${PORT}`);
  console.log(`🤖 AI: Groq llama3-8b-8192  ✅ FREE`);
  console.log(`🔑 Auth: JWT  ✅ FREE`);
  console.log(`📄 PDF: pdf-parse  ✅ FREE`);
  console.log(`\n👤 admin@flashgen.com / admin123`);
  console.log(`👤 john.doe@example.com / password123\n`);
});
