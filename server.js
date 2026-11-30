const express = require('express');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');
const fetch = require('node-fetch');

const app = express();
const PORT = 7777;
const DB_FILE = './db.json';
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const secret = JSON.parse(fs.readFileSync('./secret.json', 'utf8'));
const API_KEY = secret.p1 + secret.p2;
const BASE_URL = secret.base_url.replace(/\/$/, '');

let db = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : { users: {} };
function saveDB() {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function cleanupInactiveUsers() {
    const now = Date.now();
    let changed = false;
    for (const [login, user] of Object.entries(db.users)) {
        if (now - (user.lastSeen || 0) > THIRTY_DAYS_MS) {
            delete db.users[login];
            changed = true;
        }
    }
    if (changed) saveDB();
}
setInterval(cleanupInactiveUsers, 60 * 60 * 1000);
cleanupInactiveUsers();

const MAX_LIMITS = { chat: 35, image: 10, video: 5 };
function hashPass(pass) {
    return crypto.createHash('sha256').update(pass).digest('hex');
}

function authMiddleware(req, res, next) {
    const { login, token } = req.body.login ? req.body : req.query;
    const user = db.users[login];
    if (!user || user.token !== token) {
        return res.status(401).json({ error: 'Требуется авторизация' });
    }
    user.lastSeen = Date.now();
    if (!user.chats) user.chats = [];
    if (!user.history) user.history = [];

    const today = new Date().toISOString().split('T').at(0);
    if (user.limits.date !== today) {
        user.limits = { date: today, chat: 0, image: 0, video: 0 };
    }
    saveDB();
    req.user = user;
    next();
}

app.post('/api/register', (req, res) => {
    const { login, password } = req.body;
    if (!login || !password || login.length < 3 || password.length < 4) {
        return res.status(400).json({ error: 'Логин от 3 символов, пароль от 4.' });
    }
    if (db.users[login]) return res.status(400).json({ error: 'Логин уже занят.' });

    const token = crypto.randomBytes(24).toString('hex');
    const today = new Date().toISOString().split('T').at(0);
    db.users[login] = {
        password: hashPass(password),
        token,
        lastSeen: Date.now(),
        limits: { date: today, chat: 0, image: 0, video: 0 },
        chats: [],
        history: []
    };
    saveDB();
    res.json({ login, token });
});

app.post('/api/login', (req, res) => {
    const { login, password } = req.body;
    const user = db.users[login];
    if (!user || user.password !== hashPass(password)) {
        return res.status(400).json({ error: 'Неверный логин или пароль.' });
    }
    user.lastSeen = Date.now();
    saveDB();
    res.json({ login, token: user.token });
});

app.get('/api/state', authMiddleware, (req, res) => {
    res.json({
        limits: {
            chat: MAX_LIMITS.chat - req.user.limits.chat,
            image: MAX_LIMITS.image - req.user.limits.image,
            video: MAX_LIMITS.video - req.user.limits.video
        },
        chats: req.user.chats,
        history: req.user.history
    });
});

// Чат
app.post('/api/chat', authMiddleware, async (req, res) => {
    const { message, chatId } = req.body;
    if (req.user.limits.chat >= MAX_LIMITS.chat) {
        return res.status(429).json({ error: 'Лимит сообщений (35/день) исчерпан.' });
    }

    let chat = req.user.chats.find(c => c.id === chatId);
    if (!chat) {
        chat = {
            id: 'chat_' + Date.now(),
            title: message.slice(0, 28) + (message.length > 28 ? '...' : ''),
            messages: [],
            updatedAt: Date.now()
        };
        req.user.chats.unshift(chat);
    }

    chat.messages.push({ role: 'user', content: message });
    chat.updatedAt = Date.now();

    try {
        const response = await fetch(`${BASE_URL}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: secret.chat_model,
                messages: [
                    { role: 'system', content: secret.system_prompt },
                    ...chat.messages.slice(-10)
                ]
            })
        });
        const text = await response.text();
        let data;
        try { data = JSON.parse(text); } catch (e) { throw new Error('Ответ API не JSON: ' + text.slice(0, 120)); }
        if (!response.ok) throw new Error(data.error?.message || JSON.stringify(data));

        const firstChoice = Array.isArray(data.choices) ? data.choices.at(0) : null;
        const reply = firstChoice?.message?.content || 'Нет ответа от модели.';

        req.user.limits.chat += 1;
        chat.messages.push({ role: 'assistant', content: reply });
        saveDB();

        res.json({
            reply,
            chatId: chat.id,
            chats: req.user.chats,
            remaining: MAX_LIMITS.chat - req.user.limits.chat
        });
    } catch (err) {
        chat.messages.pop();
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/chat/delete', authMiddleware, (req, res) => {
    const { chatId } = req.body;
    req.user.chats = req.user.chats.filter(c => c.id !== chatId);
    saveDB();
    res.json({ chats: req.user.chats });
});

// Универсальная функция запуска и ожидания задачи /media/generate
async function runMediaJob(payload) {
    const startRes = await fetch(`${BASE_URL}/media/generate`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const startText = await startRes.text();
    let data;
    try { data = JSON.parse(startText); } catch (e) { throw new Error('Ответ /media/generate не JSON: ' + startText.slice(0, 150)); }
    if (!startRes.ok) throw new Error(data.error?.message || data.message || JSON.stringify(data));

    // Если ссылка вернулась сразу
    const directUrl = data.url || data.output?.url || data.result?.url || (Array.isArray(data.output) ? data.output.at(0) : null);
    if (directUrl && typeof directUrl === 'string') return directUrl;

    // Если вернулся ID задания — опрашиваем статус до готовности
    const jobId = data.id || data.job_id || data.task_id;
    if (!jobId) throw new Error('Не получен ни URL, ни ID задания: ' + startText.slice(0, 180));

    for (let i = 0; i < 45; i++) {
        await new Promise(r => setTimeout(r, 3000));
        const checkRes = await fetch(`${BASE_URL}/media/jobs/${jobId}`, {
            headers: { 'Authorization': `Bearer ${API_KEY}` }
        });
        if (!checkRes.ok) continue;
        const job = await checkRes.json();

        const status = (job.status || '').toLowerCase();
        if (status === 'failed' || status === 'error') {
            throw new Error(job.error || 'Генерация завершилась с ошибкой');
        }
        const readyUrl = job.url || job.output?.url || job.result?.url || (Array.isArray(job.output) ? job.output.at(0) : null) || (Array.isArray(job.urls) ? job.urls.at(0) : null);
        if (readyUrl) return readyUrl;
    }
    throw new Error('Превышено время ожидания генерации.');
}

// Генерация фото
app.post('/api/image', authMiddleware, async (req, res) => {
    const { prompt } = req.body;
    if (req.user.limits.image >= MAX_LIMITS.image) {
        return res.status(429).json({ error: 'Лимит фото (10/день) исчерпан.' });
    }

    try {
        const url = await runMediaJob({
            model: secret.image_model,
            prompt
        });

        req.user.limits.image += 1;
        req.user.history.unshift({ type: 'image', prompt, result: url, time: Date.now() });
        if (req.user.history.length > 30) req.user.history.pop();
        saveDB();

        res.json({ url, remaining: MAX_LIMITS.image - req.user.limits.image, history: req.user.history });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Генерация видео (добавлен duration: 5)
app.post('/api/video', authMiddleware, async (req, res) => {
    const { prompt } = req.body;
    if (req.user.limits.video >= MAX_LIMITS.video) {
        return res.status(429).json({ error: 'Лимит видео (5/день) исчерпан.' });
    }

    try {
        const url = await runMediaJob({
            model: secret.video_model,
            prompt,
            duration: 5
        });

        req.user.limits.video += 1;
        req.user.history.unshift({ type: 'video', prompt, result: url, time: Date.now() });
        if (req.user.history.length > 30) req.user.history.pop();
        saveDB();

        res.json({ url, remaining: MAX_LIMITS.video - req.user.limits.video, history: req.user.history });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.listen(PORT, '0.0.0.0', () => console.log(`Blox-fox AI Server запущен на порту ${PORT}`));
