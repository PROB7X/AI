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

// Загрузка и сохранение базы данных
let db = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : { users: {} };
function saveDB() {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

// Очистка аккаунтов без захода > 30 дней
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

// Проверка авторизации
function authMiddleware(req, res, next) {
    const { login, token } = req.body.login ? req.body : req.query;
    const user = db.users[login];
    if (!user || user.token !== token) {
        return res.status(401).json({ error: 'Требуется авторизация' });
    }
    user.lastSeen = Date.now();
    const today = new Date().toISOString().split('T');
    if (user.limits.date !== today) {
        user.limits = { date: today, chat: 0, image: 0, video: 0 };
    }
    saveDB();
    req.user = user;
    req.login = login;
    next();
}

// Регистрация
app.post('/api/register', (req, res) => {
    const { login, password } = req.body;
    if (!login || !password || login.length < 3 || password.length < 4) {
        return res.status(400).json({ error: 'Логин от 3 символов, пароль от 4.' });
    }
    if (db.users[login]) return res.status(400).json({ error: 'Логин уже занят.' });

    const token = crypto.randomBytes(24).toString('hex');
    const today = new Date().toISOString().split('T');
    db.users[login] = {
        password: hashPass(password),
        token,
        lastSeen: Date.now(),
        limits: { date: today, chat: 0, image: 0, video: 0 },
        history: []
    };
    saveDB();
    res.json({ login, token });
});

// Вход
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

// Состояние профиля (лимиты + история)
app.get('/api/state', authMiddleware, (req, res) => {
    res.json({
        limits: {
            chat: MAX_LIMITS.chat - req.user.limits.chat,
            image: MAX_LIMITS.image - req.user.limits.image,
            video: MAX_LIMITS.video - req.user.limits.video
        },
        history: req.user.history
    });
});

// Чат
app.post('/api/chat', authMiddleware, async (req, res) => {
    const { message } = req.body;
    if (req.user.limits.chat >= MAX_LIMITS.chat) {
        return res.status(429).json({ error: 'Лимит сообщений (35/день) исчерпан.' });
    }
    req.user.limits.chat += 1;

    try {
        const response = await fetch(`${BASE_URL}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: secret.chat_model,
                messages: [
                    { role: 'system', content: secret.system_prompt },
                    { role: 'user', content: message }
                ]
            })
        });
        const data = await response.json();
        const reply = data.choices?.?.message?.content || 'Нет ответа.';
        req.user.history.unshift({ type: 'chat', prompt: message, result: reply, time: Date.now() });
        if (req.user.history.length > 50) req.user.history.pop();
        saveDB();
        res.json({ reply, remaining: MAX_LIMITS.chat - req.user.limits.chat, history: req.user.history });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Картинки
app.post('/api/image', authMiddleware, async (req, res) => {
    const { prompt } = req.body;
    if (req.user.limits.image >= MAX_LIMITS.image) {
        return res.status(429).json({ error: 'Лимит фото (10/день) исчерпан.' });
    }
    req.user.limits.image += 1;

    try {
        const response = await fetch(`${BASE_URL}/v1/images/generations`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: secret.image_model, prompt, n: 1, size: "1024x1024" })
        });
        const data = await response.json();
        const url = data.data?.?.url || data.url;
        if (!url) throw new Error('Ссылка на фото не получена');
        req.user.history.unshift({ type: 'image', prompt, result: url, time: Date.now() });
        if (req.user.history.length > 50) req.user.history.pop();
        saveDB();
        res.json({ url, remaining: MAX_LIMITS.image - req.user.limits.image, history: req.user.history });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Видео
app.post('/api/video', authMiddleware, async (req, res) => {
    const { prompt } = req.body;
    if (req.user.limits.video >= MAX_LIMITS.video) {
        return res.status(429).json({ error: 'Лимит видео (5/день) исчерпан.' });
    }
    req.user.limits.video += 1;

    try {
        const response = await fetch(`${BASE_URL}/v1/video/generations`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: secret.video_model, prompt })
        });
        const data = await response.json();
        const url = data.data?.?.url || data.url || data.video_url;
        if (!url) throw new Error('Ссылка на видео не получена');
        req.user.history.unshift({ type: 'video', prompt, result: url, time: Date.now() });
        if (req.user.history.length > 50) req.user.history.pop();
        saveDB();
        res.json({ url, remaining: MAX_LIMITS.video - req.user.limits.video, history: req.user.history });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.listen(PORT, '0.0.0.0', () => console.log(`Blox-fox AI Server запущен на порту ${PORT}`));
