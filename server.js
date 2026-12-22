const express = require('express');
const fs = require('fs');
// API Key などの環境変数は .env.local から読み込む
require('dotenv').config({ path: '.env.local' });

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json());
app.use(express.static('public'));

// ===== 設定 =====
// 利用するLLMプロバイダを選択します（'openai' または 'gemini'）
const PROVIDER = 'openai';

// プロバイダごとに利用するモデル
const MODELS = {
    openai: 'gpt-6-luna',        // OpenAI（デフォルト）
    gemini: 'gemini-4-hydrogen', // Google Gemini
};
const MODEL = MODELS[PROVIDER];

let promptTemplate;
try {
    promptTemplate = fs.readFileSync('prompt.md', 'utf8');
} catch (error) {
    console.error('Error reading prompt.md:', error);
    process.exit(1);
}

let tripPromptTemplate;
try {
    tripPromptTemplate = fs.readFileSync('trip-prompt.md', 'utf8');
} catch (error) {
    console.error('Error reading trip-prompt.md:', error);
    process.exit(1);
}

const OPENAI_API_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';

// public/ 内の .html 一覧を返す（index.html がこの一覧を使ってリンクを表示する）
app.get('/api/pages', (req, res) => {
    const files = fs.readdirSync('public')
        .filter(name => name.endsWith('.html') && name !== 'index.html');
    res.json(files);
});

// 問題数の上限（過剰なリクエストでトークンを浪費しないようにする）
const MAX_COUNT = 20;

app.post('/api/', async (req, res) => {
    try {
        // title と、変数置換に使うその他のキーを受け取る
        // （prompt.md がプロンプトを定義するので、リクエストでの上書きは許可しない）
        const { title = 'Generated Content', ...variables } = req.body;

        // count が指定されている場合は 1〜MAX_COUNT の範囲に収める
        if (variables.count !== undefined) {
            const count = Number(variables.count);
            if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
                return res.status(400).json({
                    error: `count must be an integer between 1 and ${MAX_COUNT}`,
                });
            }
        }

        // prompt.md のテンプレート変数 ${key} をリクエストの値で置換する
        const finalPrompt = fillTemplate(promptTemplate, variables);

        let result;
        if (PROVIDER === 'openai') {
            result = await callOpenAI(finalPrompt);
        } else if (PROVIDER === 'gemini') {
            result = await callGemini(finalPrompt);
        } else {
            return res.status(400).json({ error: 'Invalid provider configuration' });
        }

        res.json({
            title: title,
            data: result,
        });

    } catch (error) {
        // 詳細はサーバーログにのみ出力し、クライアントには汎用メッセージを返す
        console.error('API Error:', error);
        res.status(500).json({ error: 'Failed to generate content. Please try again.' });
    }
});

// 入力条件から日帰りの立ち寄りプランを作る専用エンドポイント
app.post('/api/trip', async (req, res) => {
    try {
        const { origin, area, departureAt, hours, budget, style, request = '' } = req.body;
        const cleanOrigin = typeof origin === 'string' ? origin.trim() : '';
        const cleanArea = typeof area === 'string' ? area.trim() : '';
        const cleanDepartureAt = typeof departureAt === 'string' ? departureAt.trim() : '';
        const cleanRequest = typeof request === 'string' ? request.trim() : '';
        const cleanStyle = typeof style === 'string' ? style.trim() : '';
        const numericHours = Number(hours);
        const numericBudget = Number(budget);

        if (!cleanOrigin || cleanOrigin.length > 100 || !cleanArea || cleanArea.length > 100) {
            return res.status(400).json({ error: '出発地と行き先はそれぞれ1〜100文字で入力してください。' });
        }
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(cleanDepartureAt) || !Number.isFinite(Date.parse(cleanDepartureAt))) {
            return res.status(400).json({ error: '出発予定日時を入力してください。' });
        }
        if (!Number.isInteger(numericHours) || numericHours < 2 || numericHours > 12) {
            return res.status(400).json({ error: '時間は2〜12時間で指定してください。' });
        }
        if (!Number.isInteger(numericBudget) || numericBudget < 0 || numericBudget > 100000) {
            return res.status(400).json({ error: '予算は0〜100,000円で指定してください。' });
        }
        if (!cleanStyle || cleanStyle.length > 40 || cleanRequest.length > 240) {
            return res.status(400).json({ error: 'スタイルまたは追加リクエストの文字数を確認してください。' });
        }

        const finalPrompt = fillTemplate(tripPromptTemplate, {
            origin: cleanOrigin,
            area: cleanArea,
            departureAt: cleanDepartureAt,
            hours: numericHours,
            budget: numericBudget,
            style: cleanStyle,
            request: cleanRequest || '特になし',
        });
        let tripData = await callOpenAIJSON(finalPrompt);
        if (!isValidTripData(tripData)) {
            throw new Error('The generated itinerary did not match the required JSON structure.');
        }
        let itinerary = tripData.itinerary;
        let totalEstimatedCost = sumTripCosts(itinerary);
        const minimumTarget = Math.ceil(numericBudget * 0.9);

        if (totalEstimatedCost === null || totalEstimatedCost < minimumTarget || totalEstimatedCost > numericBudget) {
            const correctionPrompt = `${finalPrompt}\n\n予算配分を調整してください。各スポットの estimatedCost を「約1,200円」または「0円」の形式にし、合計を ${minimumTarget}〜${numericBudget}円に収めてください。行き先と希望に合った現実的な費用にし、金額を水増ししたり無関係な出費を加えたりしないでください。\n現行案: ${JSON.stringify(tripData)}`;
            tripData = await callOpenAIJSON(correctionPrompt);
            if (!isValidTripData(tripData)) {
                throw new Error('The corrected itinerary did not match the required JSON structure.');
            }
            itinerary = tripData.itinerary;
            totalEstimatedCost = sumTripCosts(itinerary);
        }

        if (totalEstimatedCost === null || totalEstimatedCost < minimumTarget || totalEstimatedCost > numericBudget) {
            throw new Error('The generated itinerary did not fit the requested budget range.');
        }

        res.json({ data: tripData, totalEstimatedCost });
    } catch (error) {
        if (error.status) {
            console.error(`Trip API provider returned HTTP ${error.status}.`);
        } else {
            console.error('Trip API Error:', error.message);
        }
        if (!process.env.OPENAI_API_KEY || error.status === 401) {
            return res.status(503).json({
                error: 'OpenAI APIキーが未設定または無効です。.env.local の OPENAI_API_KEY を確認してサーバーを再起動してください。',
            });
        }
        if (error.status === 429) {
            return res.status(503).json({ error: 'OpenAI APIの利用上限に達しました。APIの利用状況を確認してください。' });
        }
        if (error.status === 400) {
            return res.status(503).json({ error: 'OpenAI APIのリクエストが拒否されました。モデル設定を確認してください。' });
        }
        res.status(500).json({ error: 'プランを作れませんでした。少し待ってからもう一度お試しください。' });
    }
});

function isValidTripStop(stop) {
    const fields = ['time', 'title', 'description', 'location', 'estimatedCost', 'category', 'tip'];
    return stop && typeof stop === 'object' && !Array.isArray(stop) &&
        Object.keys(stop).length === fields.length + 1 &&
        fields.every(key => typeof stop[key] === 'string' && stop[key].trim().length > 0) &&
        (stop.shop === null || isValidShop(stop.shop));
}

function isValidTripData(tripData) {
    const itinerary = tripData?.itinerary;
    const transport = tripData?.transport;
    return tripData && typeof tripData === 'object' && !Array.isArray(tripData) &&
        Object.keys(tripData).length === 2 &&
        transport && typeof transport === 'object' && !Array.isArray(transport) &&
        Object.keys(transport).length === 4 &&
        ['overview', 'duration', 'arrivalPoint', 'note'].every(key => typeof transport[key] === 'string' && transport[key].trim()) &&
        Array.isArray(itinerary) && itinerary.length >= 3 && itinerary.length <= 6 &&
        itinerary.every(isValidTripStop);
}

function isValidShop(shop) {
    const fields = ['name', 'genre', 'address', 'recommendedItem', 'price', 'openingHours', 'access', 'reason'];
    return shop && typeof shop === 'object' && !Array.isArray(shop) &&
        Object.keys(shop).length === fields.length &&
        fields.every(key => typeof shop[key] === 'string' && shop[key].trim().length > 0);
}

function sumTripCosts(itinerary) {
    const costs = itinerary.map(({ estimatedCost }) => {
        const match = estimatedCost.match(/^約?((?:\d{1,3}(?:,\d{3})+|\d+))円$/);
        if (!match) return null;
        const amount = Number(match[1].replace(/,/g, ''));
        return Number.isSafeInteger(amount) ? amount : null;
    });
    if (costs.some(cost => cost === null)) return null;
    return costs.reduce((total, cost) => total + cost, 0);
}

// prompt.md 内の ${key} を variables の値で安全に置換する
function fillTemplate(template, variables) {
    return template.replace(/\$\{(\w+)\}/g, (match, key) => {
        return Object.prototype.hasOwnProperty.call(variables, key)
            ? String(variables[key])
            : match; // 対応する値がなければそのまま残す
    });
}

async function callOpenAI(prompt) {
    const parsedData = await callOpenAIJSON(prompt, 8192);
    return extractArrayFromObject(parsedData);
}

async function callOpenAIJSON(prompt, maxCompletionTokens = 8192) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
        throw new Error('OPENAI_API_KEY environment variable is not set');
    }

    const response = await fetch(OPENAI_API_ENDPOINT, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model: MODEL,
            messages: [
                { role: 'system', content: prompt }
            ],
            max_completion_tokens: maxCompletionTokens,
            response_format: { type: "json_object" }
        })
    });

    if (!response.ok) {
        const error = new Error(`OpenAI API request failed with status ${response.status}.`);
        error.status = response.status;
        throw error;
    }

    const data = await response.json();
    const completion = data.choices?.[0];
    const responseText = completion?.message?.content;
    if (completion?.finish_reason === 'length') {
        const error = new Error('OpenAI reached the completion token limit before finishing the response.');
        error.code = 'OUTPUT_LIMIT_REACHED';
        throw error;
    }
    if (typeof responseText !== 'string' || !responseText.trim()) {
        const error = new Error(`OpenAI returned no message content (finish_reason: ${completion?.finish_reason || 'unknown'}).`);
        error.code = 'EMPTY_COMPLETION';
        throw error;
    }
    try {
        return JSON.parse(responseText);
    } catch (parseError) {
        throw new Error('Failed to parse LLM response: ' + parseError.message);
    }
}

async function callGemini(prompt) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        throw new Error('GEMINI_API_KEY environment variable is not set');
    }

    const response = await fetch(`${GEMINI_API_BASE_URL}${MODEL}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            contents: [{
                parts: [{ text: prompt }]
            }],
            generationConfig: {
                // 思考型モデルでは思考トークンもこの上限に含まれるため、余裕を持たせる
                maxOutputTokens: 8192,
                response_mime_type: "application/json",
                // クイズ生成に深い思考は不要。HIGH（既定）だと思考で上限に達し JSON が途中で切れることがある
                thinkingConfig: { thinkingLevel: "LOW" }
            }
        })
    });

    if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error?.message || 'Gemini API error');
    }

    const data = await response.json();
    const responseText = data.candidates[0].content.parts[0].text;
    return extractArray(responseText);
}

// LLM が返した JSON 文字列をパースし、最初に見つかった配列を取り出す
function extractArray(responseText) {
    let parsedData;
    try {
        parsedData = JSON.parse(responseText);
    } catch (parseError) {
        throw new Error('Failed to parse LLM response: ' + parseError.message);
    }

    return extractArrayFromObject(parsedData);
}

function extractArrayFromObject(parsedData) {
    if (!parsedData || typeof parsedData !== 'object' || Array.isArray(parsedData)) {
        throw new Error('The LLM response must be a JSON object.');
    }

    const arrayData = Object.values(parsedData).find(Array.isArray);
    if (!arrayData) {
        throw new Error('No array found in the LLM response object.');
    }
    return arrayData;
}

app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Config: ${PROVIDER} - ${MODEL}`);
});
