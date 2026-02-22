console.log('🏁 Unified Service Script Starting...');
const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 8080;

app.use(cors());
app.use(express.json());

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434';

// ── Database ────────────────────────────────────────────────
let pool;

async function initDb() {
    pool = mysql.createPool({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '12345',
        database: process.env.DB_NAME || 'patientdb',
        connectionLimit: 5
    });

    const conn = await pool.getConnection();
    console.log('✅ Connected to MySQL');

    // Create tables
    await conn.query(`
        CREATE TABLE IF NOT EXISTS patients (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            first_name VARCHAR(100),
            last_name VARCHAR(100),
            date_of_birth DATE,
            gender VARCHAR(10),
            email VARCHAR(150),
            phone_number VARCHAR(20),
            address TEXT,
            ssn VARCHAR(20),
            insurance_provider VARCHAR(100),
            insurance_policy_number VARCHAR(50),
            status VARCHAR(20) DEFAULT 'Active',
            last_visit DATE,
            ai_health_status VARCHAR(20) DEFAULT 'Stable'
        )
    `);

    await conn.query(`
        CREATE TABLE IF NOT EXISTS claims (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            patient_id BIGINT,
            claim_number VARCHAR(50) UNIQUE,
            amount DECIMAL(10,2),
            status ENUM('Draft','Submitted','Under Review','Approved','Denied') DEFAULT 'Draft',
            denial_reason TEXT,
            payer VARCHAR(100),
            service_date DATE DEFAULT (CURRENT_DATE),
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

    conn.release();
    console.log('✅ Tables ready');
}

// ── PATIENTS API ────────────────────────────────────────────

// Get all patients
app.get('/api/patients', async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM patients ORDER BY id DESC');
        // Map to camelCase for frontend
        const mapped = rows.map(p => ({
            id: p.id,
            firstName: p.first_name,
            lastName: p.last_name,
            email: p.email,
            phoneNumber: p.phone_number,
            insuranceProvider: p.insurance_provider,
            status: p.status,
            aiHealthStatus: p.ai_health_status,
            lastVisit: p.last_visit
        }));
        res.json(mapped);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Add patient
app.post('/api/patients', async (req, res) => {
    const { first_name, last_name, date_of_birth, gender, email, phone_number, address, ssn, insurance_provider, insurance_policy_number } = req.body;
    try {
        const [result] = await pool.query(
            'INSERT INTO patients (first_name, last_name, date_of_birth, gender, email, phone_number, address, ssn, insurance_provider, insurance_policy_number) VALUES (?,?,?,?,?,?,?,?,?,?)',
            [first_name, last_name, date_of_birth, gender, email, phone_number, address, ssn, insurance_provider, insurance_policy_number]
        );
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── CLAIMS API ──────────────────────────────────────────────

// Get all claims (with patient name)
app.get('/api/claims', async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT c.*, CONCAT(p.first_name, ' ', p.last_name) AS patient_name, p.insurance_provider
            FROM claims c
            LEFT JOIN patients p ON c.patient_id = p.id
            ORDER BY c.created_at DESC
        `);
        // Map to frontend structure
        const mapped = rows.map(c => ({
            id: c.claim_number || `CLM-${c.id}`,
            patient: c.patient_name || 'Unknown Patient',
            payer: c.payer || c.insurance_provider || 'Self-Pay',
            amount: `$${parseFloat(c.amount || 0).toLocaleString()}`,
            status: c.status,
            risk: c.status === 'Denied' ? 'High' : (c.amount > 5000 ? 'Medium' : 'Low'),
            impact: c.status === 'Denied' ? `-$${parseFloat(c.amount || 0).toLocaleString()}` : `+$${parseFloat(c.amount || 0).toLocaleString()}`
        }));
        res.json(mapped);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Submit a new claim
app.post('/api/claims', async (req, res) => {
    const { patient_id, claim_number, amount, payer } = req.body;
    try {
        const [result] = await pool.query(
            'INSERT INTO claims (patient_id, claim_number, amount, payer, status) VALUES (?,?,?,?,?)',
            [patient_id, claim_number, amount, payer, 'Submitted']
        );
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── OLLAMA AI: DENIAL PREDICTION ────────────────────────────

// Analyze a claim for denial risk using Ollama
app.post('/api/ai/denial-check', async (req, res) => {
    const { claim_id } = req.body;

    try {
        // Get claim + patient details
        const [claims] = await pool.query(`
            SELECT c.*, CONCAT(p.first_name, ' ', p.last_name) AS patient_name, 
                   p.insurance_provider, p.insurance_policy_number
            FROM claims c
            LEFT JOIN patients p ON c.patient_id = p.id
            WHERE c.id = ?
        `, [claim_id]);

        if (claims.length === 0) return res.status(404).json({ error: 'Claim not found' });

        const claim = claims[0];

        console.log(`🤖 Asking Ollama to analyze claim ${claim.claim_number}...`);

        const prompt = `You are a healthcare Revenue Cycle Management (RCM) expert.

Analyze this insurance claim and predict if it will be DENIED or APPROVED:

Claim Number: ${claim.claim_number}
Amount: $${claim.amount}
Payer/Insurance: ${claim.payer || claim.insurance_provider}
Patient: ${claim.patient_name}
Policy: ${claim.insurance_policy_number}

Respond in this exact JSON format:
{
  "prediction": "APPROVED" or "DENIED",
  "risk_score": (number 0-100),
  "reason": "brief explanation of why",
  "recommendation": "what action to take"
}

Return ONLY the JSON, no other text.`;

        const ollamaRes = await fetch(`${OLLAMA_URL}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'llama3',
                prompt: prompt,
                stream: false,
                format: 'json'
            })
        });

        const ollamaData = await ollamaRes.json();
        const aiResult = JSON.parse(ollamaData.response);

        // Update claim status based on AI prediction
        if (aiResult.prediction === 'DENIED') {
            await pool.query(
                'UPDATE claims SET status = "Denied", denial_reason = ? WHERE id = ?',
                [aiResult.reason, claim_id]
            );
        }

        console.log(`✅ AI prediction for ${claim.claim_number}: ${aiResult.prediction}`);

        res.json({
            claim: claim.claim_number,
            patient: claim.patient_name,
            amount: claim.amount,
            draftText: aiResult.prediction === 'DENIED' ? `APPEAL DRAFT: ${aiResult.reason}. ${aiResult.recommendation}` : 'Claim is Approved.',
            ...aiResult
        });
    } catch (err) {
        console.error('❌ Ollama error:', err.message);
        res.status(500).json({ error: 'AI analysis failed: ' + err.message });
    }
});

// Generate appeal letter for denied claim
app.post('/api/ai/generate-appeal', async (req, res) => {
    const { claim_id } = req.body;

    try {
        const [claims] = await pool.query(`
            SELECT c.*, CONCAT(p.first_name, ' ', p.last_name) AS patient_name, p.insurance_provider
            FROM claims c LEFT JOIN patients p ON c.patient_id = p.id
            WHERE c.id = ?
        `, [claim_id]);

        if (claims.length === 0) return res.status(404).json({ error: 'Claim not found' });
        const claim = claims[0];

        console.log(`🤖 Generating appeal letter for ${claim.claim_number}...`);

        const prompt = `Write a professional medical appeal letter for this denied insurance claim:

Claim: ${claim.claim_number}
Patient: ${claim.patient_name}  
Amount: $${claim.amount}
Payer: ${claim.payer || claim.insurance_provider}
Denial Reason: ${claim.denial_reason || 'Not specified'}

Write ONLY the letter text. Be professional and assertive.`;

        const ollamaRes = await fetch(`${OLLAMA_URL}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'llama3',
                prompt: prompt,
                stream: false
            })
        });

        const data = await ollamaRes.json();
        res.json({
            success: true,
            appeal_letter: data.response,
            draftText: data.response // Support both names
        });
    } catch (err) {
        console.error('❌ Appeal generation error:', err.message);
        res.status(500).json({ error: 'Appeal generation failed: ' + err.message });
    }
});

// ── ENDPOINTS FOR FRONTEND COMPATIBILITY ────────────────────

// Verification
app.get('/api/verifications', async (req, res) => {
    res.json([{ id: 1, patient: 'KALLI RANJIT', status: 'Verified', date: new Date() }]);
});

app.post('/api/verify', async (req, res) => {
    res.json({ success: true, message: 'Insurance verified via Unified Service' });
});

// Medical Coding (Mock)
app.get('/api/encounters/number/:no', (req, res) => {
    res.json({ id: 1, number: req.params.no, note: 'Patient presents with chest pain...' });
});

app.get('/api/coding/suggestions/:id', (req, res) => {
    res.json([
        { code: 'I20.9', description: 'Angina pectoris, unspecified', confidence: 0.95 },
        { code: 'R07.9', description: 'Chest pain, unspecified', confidence: 0.88 }
    ]);
});

app.post('/api/coding/status', (req, res) => res.json({ success: true }));

// Denial Summary (Mock for Stats)
app.get('/api/denials/summary', (req, res) => res.json({
    heat: '42%',
    level: 'Elevated Risk',
    savedRevenue: '$12,450',
    claimsFlagged: 8
}));

app.get('/api/denials/reasons', (req, res) => res.json([
    { name: 'Auth Missing', value: 34 },
    { name: 'Coding Error', value: 28 },
    { name: 'Eligibility', value: 22 },
    { name: 'Duplicate', value: 16 }
]));

app.get('/api/denials/critical', async (req, res) => {
    const [rows] = await pool.query('SELECT claim_number as claim, payer, denial_reason as reason, amount as impact FROM claims WHERE status = "Denied"');
    // Add mock probability for UI
    const claims = rows.map(r => ({ ...r, prob: '85%' }));
    res.json(claims);
});

app.get('/api/denials/insights', (req, res) => res.json({
    title: 'Payer Pattern Analysis',
    explanation: 'We have detected a 15% increase in denials from Blue Cross Blue Shield related to experimental procedure codes. Recommend updating pre-billing rules for oncology encounters.'
}));

// Appeals
app.get('/api/appeals', (req, res) => res.json([]));
app.post('/api/appeals/generate', async (req, res) => {
    // Redirect to the new AI generation endpoint logic
    req.body.claim_id = req.body.claimId; // support camelCase from frontend
    return app._router.handle(req, res, () => { });
});

// Analytics (Mock)
app.get('/api/analytics/forecast', (req, res) => res.json([
    { name: 'Jan', actual: 400, forecast: 420 },
    { name: 'Feb', actual: 300, forecast: 450 },
    { name: 'Mar', actual: 600, forecast: 580 },
    { name: 'Apr', actual: 800, forecast: 750 },
    { name: 'May', actual: 500, forecast: 620 },
    { name: 'Jun', actual: 900, forecast: 850 }
]));

app.get('/api/analytics/payers', (req, res) => res.json([
    { name: 'Medicare', collection: 92, turnaround: 14 },
    { name: 'Aetna', collection: 85, turnaround: 22 },
    { name: 'BCBS', collection: 88, turnaround: 18 },
    { name: 'United', collection: 79, turnaround: 28 }
]));

app.get('/api/analytics/vitals', (req, res) => res.json([
    { label: 'Clean Claim Rate', value: '94.2', target: '95.0', unit: '%' },
    { label: 'Days in A/R', value: '32', target: '35', reverse: true, unit: 'Days' },
    { label: 'Denial Rate', value: '12.4', target: '10.0', reverse: true, unit: '%' },
    { label: 'Appeal Success', value: '68.5', target: '65.0', unit: '%' }
]));

// Claims Stats
app.get('/api/claims/stats', (req, res) => res.json({
    'Draft': { count: 12, amount: '$45,200' },
    'Ready to Submit': { count: 8, amount: '$32,400' },
    'Submitted': { count: 24, amount: '$112,000' },
    'Payer Review': { count: 15, amount: '$68,500' },
    'Finalized': { count: 42, amount: '$184,000' }
}));

// Simple health check
app.get('/health', (req, res) => {
    res.json({ status: 'UP', service: 'RCM Unified Service', ollama: OLLAMA_URL });
});

// ── START ───────────────────────────────────────────────────
initDb()
    .then(() => {
        app.listen(port, () => {
            console.log(`\n🚀 RCM Unified Service running on http://localhost:${port}`);
            console.log(`📋 Patients API:  http://localhost:${port}/api/patients`);
            console.log(`💰 Claims API:    http://localhost:${port}/api/claims`);
            console.log(`🤖 AI Denial:     POST http://localhost:${port}/api/ai/denial-check`);
            console.log(`📝 AI Appeal:     POST http://localhost:${port}/api/ai/generate-appeal`);
            console.log(`🦙 Ollama:        ${OLLAMA_URL}\n`);
        });
    })
    .catch(err => {
        console.error('❌ Failed to start:', err.message);
        process.exit(1);
    });
