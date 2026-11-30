const express = require('express');
const cors = require('cors');
const fs = require('fs');
const fetch = require('node-fetch');

const app = express();
const PORT = 3001; // Новый порт

app.use(cors()); // Разрешаем запросы с GitHub Pages
app.use(express.json());

// Загружаем конфиг
const secret = JSON.parse(fs.readFileSync('./secret.json', 'utf8'));
const API_KEY = secret.p1 + secret.p2;
const BASE_URL = secret.base_url.replace(/\/$/, '');

// Хранилище лимитов в памяти (сбрасывается при смене даты)
const limitsStore = {};
const MAX_LIMITS = { chat: 35, image: 10, video: 5 };

function checkAndUseLimit(userId, type) {
    const today = new Date().toISOString().split('T')[0];
    if (!limitsStore[userId] || limitsStore[userId].date !== today) {
        limitsStore[userId] = { date: today, chat: 0, image: 0, video: 0 };
    }
    if (limitsStore[userId][type] >= MAX_LIMITS[type]) {
        return { allowed: false, remaining: 0 };
    }
    limitsStore[userId][type] += 1;
    return { 
        allowed: true, 
        remaining: MAX_LIMITS[type] - limitsStore[userId][type] 
    };
}

// Получить текущие остатки лимитов
app.get('/api/limits', (req, res) => {
    const userId = req.query.userId || req.ip;
    const today = new Date().toISOString().split('T')[0];
    const user = (limitsStore[userId] && limitsStore[userId].date === today) 
        ? limitsStore[userId] 
        : { chat: 0, image: 0, video: 0 };
        
    res.json({
        chat: MAX_LIMITS.chat - user.chat,
        image: MAX_LIMITS.image - user.image,
        video: MAX_LIMITS.video - user.video
    });
});

// 1. Чат
app.post('/api/chat', async (req, res) => {
    const { message, userId = req.ip } = req.body;
    const limit = checkAndUseLimit(userId, 'chat');
    if (!limit.allowed) return res.status(429).json({ error: 'Дневной лимит сообщений (35) исчерпан!' });

    try {
        const response = await fetch(`${BASE_URL}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${API_KEY}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: secret.chat_model,
                messages: [
                    { role: 'system', content: secret.system_prompt },
                    { role: 'user', content: message }
                ]
            })
        });
        const data = await response.json();
        const reply = data.choices?.[0]?.message?.content || 'Нет ответа от модели.';
        res.json({ reply, remaining: limit.remaining });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка сервера AI: ' + err.message });
    }
});

// 2. Генерация картинок
app.post('/api/image', async (req, res) => {
    const { prompt, userId = req.ip } = req.body;
    const limit = checkAndUseLimit(userId, 'image');
    if (!limit.allowed) return res.status(429).json({ error: 'Дневной лимит картинок (10) исчерпан!' });

    try {
        const response = await fetch(`${BASE_URL}/v1/images/generations`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${API_KEY}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: secret.image_model,
                prompt: prompt,
                n: 1,
                size: "1024x1024"
            })
        });
        const data = await response.json();
        const url = data.data?.[0]?.url || data.url;
        if (!url) throw new Error(JSON.stringify(data));
        res.json({ url, remaining: limit.remaining });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка генерации фото: ' + err.message });
    }
});

// 3. Генерация видео
app.post('/api/video', async (req, res) => {
    const { prompt, userId = req.ip } = req.body;
    const limit = checkAndUseLimit(userId, 'video');
    if (!limit.allowed) return res.status(429).json({ error: 'Дневной лимит видео (5) исчерпан!' });

    try {
        // Стандартный OpenAI-совместимый или прокси-эндпоинт для видео
        const response = await fetch(`${BASE_URL}/v1/video/generations`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${API_KEY}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: secret.video_model,
                prompt: prompt
            })
        });
        const data = await response.json();
        const url = data.data?.[0]?.url || data.url || data.video_url;
        if (!url) throw new Error(JSON.stringify(data));
        res.json({ url, remaining: limit.remaining });
    } catch (err) {
        res.status(500).json({ error: 'Ошибка генерации видео: ' + err.message });
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Blox-fox AI Server запущен на порту ${PORT}`);
});
