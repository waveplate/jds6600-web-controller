/**
 * JDS6600 Web Controller - Modernized
 */

// --- Constants & State ---
const CANVAS_WIDTH = 2048;
const CANVAS_HEIGHT = 1024;
const MAX_VALUE = 4095;
const PIXELS_PER_UNIT = 4;

let activeTab = 'tab-arb'; // Default

// Arb Editor State
let waveformData = new Int16Array(CANVAS_WIDTH).fill(0);
let selStart = null;
let selEnd = null;
let isDrawing = false;
let isSelecting = false;
let lastX = null;
let lastY = null;

// Logger
function log(msg) {
    const c = document.getElementById('console-log');
    if(!c) return;
    const time = new Date().toISOString().split('T')[1].split('.')[0];
    const line = document.createElement('div');
    line.textContent = `[${time}] ${msg}`;
    c.prepend(line);
}

// --- Protocol Class ---
class JDS6600 {
    constructor() {
        this.port = null;
        this.writer = null;
        this.reader = null;
        this.isConnected = false;
        
        this.textEncoder = new TextEncoderStream();
        this.textDecoder = new TextDecoderStream();

        this.queue = [];
        this.processing = false;
        this.stopPolling = false;
    }

    async connect() {
        if (this.isConnected) return;
        try {
            this.port = await navigator.serial.requestPort();
            await this.port.open({ baudRate: 115200 });
            
            this.textEncoder.readable.pipeTo(this.port.writable);
            this.writer = this.textEncoder.writable.getWriter();
            
            this.port.readable.pipeTo(this.textDecoder.writable);
            this.reader = this.textDecoder.readable.getReader();

            this.isConnected = true;
            this.stopPolling = false;
            log("Connected.");
            
            this.processQueue();
            return true;
        } catch (e) {
            log("Connect Failed: " + e);
            return false;
        }
    }

    async disconnect() {
        if (!this.isConnected) return;
        this.isConnected = false;
        this.stopPolling = true;
        
        try {
            await this.reader.cancel();
            await this.writer.close();
            await this.port.close();
        } catch(e) { console.warn(e); }
        log("Disconnected.");
    }

    enqueue(taskName, taskFunc) {
        return new Promise((resolve, reject) => {
            this.queue.push({ name: taskName, func: taskFunc, resolve, reject });
            this.processQueue();
        });
    }

    async processQueue() {
        if (this.processing) return;
        this.processing = true;

        while (this.queue.length > 0 && this.isConnected) {
            const task = this.queue.shift();
            try {
                const result = await task.func();
                task.resolve(result);
            } catch (e) {
                log(`Error in ${task.name}: ${e}`);
                if (e.toString().includes("NetworkError") || e.toString().includes("device has been lost")) {
                    await this.disconnect();
                    alert("Device Lost! Please reconnect.");
                }
                task.reject(e);
            }
            await new Promise(r => setTimeout(r, 40));
        }
        this.processing = false;
    }

    async writeRaw(data) {
        await this.writer.write(data);
    }

    async readLineRaw() {
        let buffer = "";
        const startTime = Date.now();
        while (Date.now() - startTime < 5000) { // Increased to 5s
            const { value, done } = await this.reader.read();
            if (done) throw new Error("Stream Closed");
            if (value) {
                buffer += value;
                if (buffer.includes('\n')) return buffer.trim();
            }
        }
        throw new Error("Timeout reading line (len=" + buffer.length + ")");
    }

    reg2txt(reg) { return (reg < 10) ? "0" + reg : "" + reg; }

    async writeReg(reg, val) {
        return this.enqueue(`Write ${reg}=${val}`, async () => {
            const cmd = `:w${this.reg2txt(reg)}=${val}.\n`;
            await this.writeRaw(cmd);
            await this.readLineRaw();
        });
    }

    async readReg(reg) {
        return this.enqueue(`Read ${reg}`, async () => {
            const cmd = `:r${this.reg2txt(reg)}=0.\n`;
            await this.writeRaw(cmd);
            const resp = await this.readLineRaw();
            if (resp && resp.includes('=')) {
                let val = resp.split('=')[1];
                if (val.endsWith('.')) val = val.slice(0, -1);
                return val;
            }
            return null;
        });
    }

    async sendArb(id, data) {
        return this.enqueue(`Send Arb ${id}`, async () => {
            const idStr = (id < 10) ? "0" + id : "" + id;
            const payload = data.join(',');
            const cmd = `:a${idStr}=${payload}.\n`;
            await this.writeRaw(cmd);
            await this.readLineRaw();
        });
    }

    // New: Get Arb Wave
    async getArb(id) {
        return this.enqueue(`Get Arb ${id}`, async () => {
            const idStr = (id < 10) ? "0" + id : "" + id;
            const cmd = `:b${idStr}=0.\n`;
            await this.writeRaw(cmd);
            const resp = await this.readLineRaw();
            
            if (resp && resp.includes('=')) {
                let val = resp.split('=')[1];
                if (val.endsWith('.')) val = val.slice(0, -1);
                
                // Parse and filter
                const points = val.split(',')
                    .map(x => x.trim())
                    .filter(x => x !== "")
                    .map(x => parseInt(x))
                    .filter(x => !isNaN(x));

                if (points.length === 2048) {
                    return new Uint16Array(points);
                } else {
                    log(`Err: Arb${id} len=${points.length}`);
                }
            } else {
                log(`Err: Invalid Arb${id} resp: ${resp ? resp.substring(0,20)+'...' : 'null'}`);
            }
            return null;
        });
    }
}

const jds = new JDS6600();
const ui1 = new SignalGenUI('sg-ch1', { channelId: 1 });
const ui2 = new SignalGenUI('sg-ch2', { channelId: 2 });
const fetchingArbs = new Set(); // Prevent duplicate fetches

// --- Screen Nav Logic ---
async function setScreen(tabId) {
    if(!jds.isConnected) return;
    
    // Writing: 0=Wave1, 1=Wave2, 2=Sys, 4=Meas, 5=Cnt, 6=Swp1, 7=Swp2, 8=Pulse, 9=Burst
    let mode = -1;
    
    if(tabId === 'tab-channels') mode = 0; 
    else if(tabId === 'tab-meas') mode = 4;
    else if(tabId === 'tab-sys') mode = 2;
    else if(tabId === 'tab-sweep') mode = 6;
    else if(tabId === 'tab-arb') mode = 0;
    // Debug: Don't change screen (mode -1)
    
    if(mode !== -1) {
        await jds.writeReg(33, mode);
    }
}


// --- UI Binding Logic ---

async function handleUIChange(ch, key, val) {
    if(!jds.isConnected) return;
    jds.stopPolling = true;

    try {
        if(key === 'enabled') {
            const e1 = ui1.state.enabled ? "1" : "0";
            const e2 = ui2.state.enabled ? "1" : "0";
            await jds.writeReg(20, `${e1},${e2}`);
        }
        else if(key === 'wave') {
            const reg = (ch === 1) ? 21 : 22;
            const idx = (ch === 1) ? ui1.getWaveformIndex(val) : ui2.getWaveformIndex(val);
            await jds.writeReg(reg, idx);
            
            // Sync Editor if Arb
            if (val.startsWith('Arbitrary')) {
                const id = parseInt(val.replace('Arbitrary', ''), 10);
                if (!isNaN(id)) {
                     document.getElementById('arb_id').value = id;
                     // Await to ensure it completes before we re-enable polling
                     await loadArbIntoEditor(id); 
                }
            }
        }
        else if(key === 'freq') {
            const reg = (ch === 1) ? 23 : 24;
            await jds.writeReg(reg, Math.round(val * 100) + ",0");
        }
        else if(key === 'ampl') {
            const reg = (ch === 1) ? 25 : 26;
            await jds.writeReg(reg, Math.round(val * 1000));
        }
        else if(key === 'offs') {
            const reg = (ch === 1) ? 27 : 28;
            const sendVal = Math.round(val * 100) + 1000;
            await jds.writeReg(reg, sendVal);
        }
        else if(key === 'duty') {
            const reg = (ch === 1) ? 29 : 30;
            await jds.writeReg(reg, Math.round(val * 10));
        }
        else if(key === 'phase' && ch === 2) {
             await jds.writeReg(31, Math.round(val * 10));
        }
    } catch(e) { console.error(e); }
    
    jds.stopPolling = false;
}

ui1.on('change', d => handleUIChange(1, d.k, d.v));
ui2.on('change', d => handleUIChange(2, d.k, d.v));

// --- Polling Logic ---

async function readAll() {
    if (!jds.isConnected) return;
    
    // Always poll active channels
    const enVal = await jds.readReg(20);
    if(enVal) {
        const parts = enVal.split(',');
        ui1.setEnabled(parts[0] === '1', true);
        ui2.setEnabled(parts[1] === '1', true);
    }
    
    const update = async (ui, regMap) => {
        let v;
        
        // Waveform
        v = await jds.readReg(regMap.wave);
        if(v!==null) {
            const wIdx = parseInt(v);
            ui.setWaveform(wIdx, true);
            
            // Check for Arbitrary Waveform Data
            if(wIdx >= 101 && wIdx <= 100 + ui.maxArbNum) {
                const arbId = wIdx - 100; // 1-60
                const name = `Arbitrary${arbId < 10 ? '0'+arbId : arbId}`;
                // If data missing, fetch it
                if(!ui.arbitraryData[name] && !fetchingArbs.has(arbId)) {
                    fetchingArbs.add(arbId);
                    log(`Auto-fetching ${name}...`);
                    
                    // Run detached
                    jds.getArb(arbId).then(data => {
                        fetchingArbs.delete(arbId);
                        if(data) {
                            ui1.setArbitraryData(name, data);
                            ui2.setArbitraryData(name, data);
                            log(`Fetched ${name}.`);
                        } else {
                            log(`Failed to fetch ${name}.`);
                        }
                    }).catch(e => {
                        fetchingArbs.delete(arbId);
                        log("Fetch Err: " + e);
                    });
                }
            }
        }
        
        v = await jds.readReg(regMap.freq);
        if(v!==null) ui.setFrequency(parseInt(v.split(',')[0]) / 100, true);
        
        v = await jds.readReg(regMap.amp);
        if(v!==null) ui.setAmplitude(parseInt(v)/1000, true);
        
        v = await jds.readReg(regMap.off);
        if(v!==null) ui.setOffset((parseInt(v)-1000)/100, true);
        
        v = await jds.readReg(regMap.duty);
        if(v!==null) ui.setDuty(parseInt(v)/10, true);
        
        if(regMap.phase) {
             v = await jds.readReg(regMap.phase);
             if(v!==null) ui.setPhase(parseInt(v)/10, true);
        }
    };

    if(!ui1.isDraggingDigit && !ui1.isDraggingWave) {
        await update(ui1, { wave:21, freq:23, amp:25, off:27, duty:29 });
    }
    if(!ui2.isDraggingDigit && !ui2.isDraggingWave) {
        await update(ui2, { wave:22, freq:24, amp:26, off:28, duty:30, phase:31 });
    }

    // --- Tab Specific Polling ---
    if (activeTab === 'tab-meas') {
        // Measure Params (36-38)
        const mM = await jds.readReg(38);
        const mC = await jds.readReg(36);
        const mG = await jds.readReg(37);
        
        if(mM) document.getElementById('meas_mode').value = mM;
        if(mC) document.getElementById('meas_coup').value = mC;
        if(mG) document.getElementById('meas_gate').value = parseInt(mG)/100;

        // Measure Data (81-86)
        const freqLow = await jds.readReg(81);
        const freqHi = await jds.readReg(82);
        const pw1 = await jds.readReg(83);
        const pw0 = await jds.readReg(84);
        const per = await jds.readReg(85);
        const duty = await jds.readReg(86);

        if(freqLow) document.getElementById('meas_val_freq').innerText = (parseInt(freqLow)/10).toFixed(1) + " Hz";
        if(per) document.getElementById('meas_val_period').innerText = (parseInt(per)/100).toFixed(2) + " us";
        if(pw1) document.getElementById('meas_val_pw1').innerText = (parseInt(pw1)/100).toFixed(2) + " us";
        if(pw0) document.getElementById('meas_val_pw0').innerText = (parseInt(pw0)/100).toFixed(2) + " us";
        if(duty) document.getElementById('meas_val_duty').innerText = (parseInt(duty)/10).toFixed(1) + " %";

    } else if (activeTab === 'tab-sweep') {
        const sStart = await jds.readReg(40);
        const sEnd = await jds.readReg(41);
        const sTime = await jds.readReg(42);
        const sDir = await jds.readReg(43);
        const sMode = await jds.readReg(44);
        
        if(sStart) document.getElementById('sweep_start_f').value = parseInt(sStart)/100;
        if(sEnd) document.getElementById('sweep_end_f').value = parseInt(sEnd)/100;
        if(sTime) document.getElementById('sweep_time').value = parseInt(sTime)/10;
        if(sDir) document.getElementById('sweep_dir').value = sDir;
        if(sMode) document.getElementById('sweep_mode').value = sMode;

        const pW = await jds.readReg(45);
        const pP = await jds.readReg(46);
        const pO = await jds.readReg(47);
        const pA = await jds.readReg(48);
        
        if(pW) document.getElementById('pulse_width').value = parseInt(pW.split(',')[0]);
        if(pP) document.getElementById('pulse_period').value = parseInt(pP.split(',')[0]);
        if(pO) document.getElementById('pulse_off').value = parseInt(pO);
        if(pA) document.getElementById('pulse_amp').value = parseInt(pA)/100;

        const bN = await jds.readReg(49);
        const bM = await jds.readReg(50);
        if(bN) document.getElementById('burst_num').value = bN;
        if(bM) document.getElementById('burst_mode').value = bM;

    } else if (activeTab === 'tab-sys') {
        const snd = await jds.readReg(51);
        if(snd) document.getElementById('sys_sound').value = snd;
        
        const lang = await jds.readReg(53);
        if(lang) document.getElementById('sys_lang').value = lang;

        const br = await jds.readReg(52); 
        if(br) {
            document.getElementById('sys_bright').value = br;
            document.getElementById('sys_bright_val').textContent = br;
        }
    }
}

// Polling Loop
const pollInd = document.getElementById('polling-indicator');
setInterval(async () => {
    if (!jds.isConnected || jds.stopPolling) {
        pollInd.textContent = "Poll: Stop";
        pollInd.style.color = "#666";
        return;
    }
    
    if (jds.queue.length > 0) return;

    pollInd.textContent = "Poll: Active";
    pollInd.style.color = "#0f0";

    try {
        await readAll();
    } catch(e) { console.warn("Poll err", e); }

}, 2000);

// --- Connection UI ---

const btnConnect = document.getElementById('btnConnect');
const statusDiv = document.getElementById('status');

btnConnect.addEventListener('click', async () => {
    if (jds.isConnected) {
        await jds.disconnect();
        statusDiv.textContent = "Disconnected";
        statusDiv.className = "status-badge disconnected";
        btnConnect.textContent = "CONNECT";
    } else {
        if (await jds.connect()) {
            statusDiv.textContent = "Connected";
            statusDiv.className = "status-badge connected";
            btnConnect.textContent = "DISCONNECT";
            
            // Initial Fetch
            // Max Arb Num (Reg 56?)
            const maxArb = await jds.readReg(56);
            if(maxArb) {
                const num = parseInt(maxArb);
                if(num > 0 && num <= 100) {
                     ui1.updateMaxArb(num);
                     ui2.updateMaxArb(num);
                }
            }

            readAll();
            
            // Auto-load the default/selected Arb slot into editor immediately
            const initialArbId = parseInt(document.getElementById('arb_id').value) || 1;
            loadArbIntoEditor(initialArbId);

            // Default to Wave 1
            await jds.writeReg(33, 0);
        }
    }
});

document.getElementById('btnStopAll').addEventListener('click', async () => {
    jds.stopPolling = true;
    await jds.writeReg(32, "0,0,0,0");
    jds.stopPolling = false;
});

// --- Tabs Logic ---
document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        document.querySelectorAll('.tool-panel').forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById(btn.dataset.tab).classList.add('active');
        activeTab = btn.dataset.tab;
        
        // Switch Screen
        if(jds.isConnected) {
            setScreen(activeTab);
            readAll();
        }
    });
});

// --- Arb Editor Logic ---
const canvas = document.getElementById('waveformCanvas');
const ctx = canvas.getContext('2d');
canvas.setAttribute('tabindex', '0'); // For Key Events

function getMousePos(e) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = CANVAS_WIDTH / rect.width;
    const scaleY = CANVAS_HEIGHT / rect.height;
    return {
        x: Math.max(0, Math.min(CANVAS_WIDTH-1, Math.floor((e.clientX - rect.left) * scaleX))),
        y: Math.max(0, Math.min(CANVAS_HEIGHT-1, Math.floor((e.clientY - rect.top) * scaleY)))
    };
}

function valToY(val) { return CANVAS_HEIGHT - (val / PIXELS_PER_UNIT); }
function yToVal(y) { return Math.max(0, Math.min(MAX_VALUE, Math.round((CANVAS_HEIGHT - y) * PIXELS_PER_UNIT))); }

function drawArbCanvas() {
    ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    ctx.fillStyle = "#111";
    ctx.fillRect(0,0,CANVAS_WIDTH, CANVAS_HEIGHT);
    
    // Grid
    ctx.beginPath();
    ctx.strokeStyle = '#333';
    ctx.lineWidth = 2;
    ctx.moveTo(0, CANVAS_HEIGHT/2); ctx.lineTo(CANVAS_WIDTH, CANVAS_HEIGHT/2); // Mid
    for(let x=0; x<=CANVAS_WIDTH; x+=256) { ctx.moveTo(x, 0); ctx.lineTo(x, CANVAS_HEIGHT); }
    ctx.stroke();

    // Axes Labels
    ctx.fillStyle = "#666";
    ctx.font = "30px monospace";
    ctx.fillText("4095", 10, 30);
    ctx.fillText("2048", 10, CANVAS_HEIGHT/2 - 10);
    ctx.fillText("0", 10, CANVAS_HEIGHT - 10);
    ctx.fillText("0", 50, CANVAS_HEIGHT - 10);
    ctx.fillText("2047", CANVAS_WIDTH - 80, CANVAS_HEIGHT - 10);

    // Waveform
    ctx.beginPath();
    ctx.strokeStyle = '#0f0';
    ctx.lineWidth = 4;
    for (let x = 0; x < CANVAS_WIDTH; x++) {
        let y = valToY(waveformData[x]);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    }
    ctx.stroke();
    
    // Selection
    if (selStart !== null && selEnd !== null) {
        let s = Math.min(selStart, selEnd);
        let e = Math.max(selStart, selEnd);
        ctx.fillStyle = "rgba(255, 0, 0, 0.3)";
        ctx.fillRect(s, 0, e-s, CANVAS_HEIGHT);
        
        // Update Info UI
        document.getElementById('arb_sel_info').innerText = `Range: ${s} to ${e} (Len: ${e-s+1})`;
    } else {
        document.getElementById('arb_sel_info').innerText = "Range: --";
    }
}

canvas.addEventListener('mousedown', (e) => {
    const pos = getMousePos(e);
    if (e.button === 0) { // Left: Draw
        isDrawing = true;
        waveformData[pos.x] = yToVal(pos.y);
        lastX = pos.x; lastY = pos.y;
        drawArbCanvas();
    } else if (e.button === 2) { // Right: Select
        isSelecting = true;
        selStart = pos.x; selEnd = pos.x;
        drawArbCanvas();
    }
});

window.addEventListener('mousemove', (e) => {
    // Canvas Hover Info
    if(e.target === canvas) {
        const pos = getMousePos(e);
        const val = yToVal(pos.y);
        document.getElementById('arb_cursor_info').innerText = `X: ${pos.x}  Y: ${val}`;
    }

    if (!isDrawing && !isSelecting) return;
    const pos = getMousePos(e);
    if (isDrawing) {
        if (lastX !== null && pos.x !== lastX) {
            let x1 = lastX, x2 = pos.x;
            let y1 = lastY, y2 = pos.y;
            if (x1 > x2) { [x1, x2] = [x2, x1]; [y1, y2] = [y2, y1]; }
            let steps = x2 - x1;
            for (let i = 0; i <= steps; i++) {
                let cx = x1 + i;
                let cy = y1 + (y2 - y1) * (i / steps);
                waveformData[cx] = yToVal(cy);
            }
        } else {
            waveformData[pos.x] = yToVal(pos.y);
        }
        lastX = pos.x; lastY = pos.y;
        drawArbCanvas();
    } else if (isSelecting) {
        selEnd = pos.x;
        drawArbCanvas();
    }
});

window.addEventListener('mouseup', () => { isDrawing = false; isSelecting = false; });
canvas.addEventListener('contextmenu', e => e.preventDefault());

// Scroll to shift selection
canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (selStart !== null && selEnd !== null) {
        let s = Math.min(selStart, selEnd);
        let eIdx = Math.max(selStart, selEnd);
        const delta = e.deltaY > 0 ? -10 : 10; // Direction
        
        for (let i = s; i <= eIdx; i++) {
            let newVal = waveformData[i] + delta;
            if (newVal > 4095) newVal = 4095;
            if (newVal < 0) newVal = 0;
            waveformData[i] = newVal;
        }
        drawArbCanvas();
    }
}, { passive: false });

// Keydown for Reset
canvas.addEventListener('keydown', (e) => {
    if ((e.key === 'Delete' || e.key === 'Backspace') && selStart !== null && selEnd !== null) {
        let s = Math.min(selStart, selEnd);
        let eIdx = Math.max(selStart, selEnd);
        for (let i = s; i <= eIdx; i++) {
            waveformData[i] = 2048; // 0V
        }
        drawArbCanvas();
    }
});

drawArbCanvas();

// Arb Tools

// Fetch logic for editor
async function loadArbIntoEditor(id) {
    if(!jds.isConnected) return;
    jds.stopPolling = true;
    log(`Loading Arbitrary${id < 10 ? '0'+id : id} into editor...`);
    const data = await jds.getArb(id);
    if(data) {
        // Update Editor Data
        for(let i=0; i<CANVAS_WIDTH; i++) waveformData[i] = data[i];
        drawArbCanvas();
        // Update Cache
        const name = `Arbitrary${id < 10 ? '0'+id : id}`;
        ui1.setArbitraryData(name, data);
        ui2.setArbitraryData(name, data);
        log(`Loaded ${name}.`);
    } else {
        log(`Failed to load ${id}.`);
    }
    jds.stopPolling = false;
}

// Arb Slot Input Logic (Debounce + Scroll)
const arbIdInput = document.getElementById('arb_id');
let arbLoadTimer = null;
let arbWheelAcc = 0;

function queueArbLoad(id) {
    if(arbLoadTimer) clearTimeout(arbLoadTimer);
    arbLoadTimer = setTimeout(() => {
        loadArbIntoEditor(id);
    }, 500);
}

arbIdInput.addEventListener('input', (e) => {
    const id = parseInt(e.target.value);
    if(!isNaN(id) && id >= 1 && id <= 60) {
        queueArbLoad(id);
    }
});

arbIdInput.addEventListener('wheel', (e) => {
    e.preventDefault();
    arbWheelAcc += e.deltaY;
    
    if(Math.abs(arbWheelAcc) > 50) { // Threshold
        let val = parseInt(arbIdInput.value) || 1;
        // deltaY < 0 (Up) -> Increase
        if(arbWheelAcc < 0) val++; else val--; 
        
        // Wrap around 1-60
        if(val < 1) val = 60;
        if(val > 60) val = 1;
        
        arbIdInput.value = val;
        queueArbLoad(val);
        arbWheelAcc = 0;
    }
}, { passive: false });

// Added LOAD button dynamically since I didn't add it in HTML
// Actually I can just add a button via JS or assume the user meant the existing UI.
// But the user said "selected from the dropdown". The channels have dropdowns.
// I handled the channel dropdown logic in `readAll`.

document.getElementById('btnLoadArb').addEventListener('click', async () => {
    const id = parseInt(document.getElementById('arb_id').value);
    await loadArbIntoEditor(id);
});

document.getElementById('btnSendArb').addEventListener('click', async () => {
    jds.stopPolling = true;
    const id = parseInt(document.getElementById('arb_id').value);
    await jds.sendArb(id, waveformData);
    
    const waveName = `Arbitrary${id < 10 ? '0'+id : id}`;
    const dataCopy = new Uint16Array(waveformData);
    ui1.setArbitraryData(waveName, dataCopy);
    ui2.setArbitraryData(waveName, dataCopy);
    
    jds.stopPolling = false;
    alert("Sent " + waveName);
});

document.getElementById('btnClearArb').addEventListener('click', () => {
    waveformData.fill(0);
    drawArbCanvas();
});
document.getElementById('btnArbToolSquare').addEventListener('click', () => {
    const cyc = parseFloat(document.getElementById('arb_cycles').value);
    const dut = parseFloat(document.getElementById('arb_duty').value)/100;
    let s=0, e=CANVAS_WIDTH-1;
    if(selStart!==null && selEnd!==null) { s=Math.min(selStart,selEnd); e=Math.max(selStart,selEnd); }
    let w = e-s+1;
    for(let i=0; i<w; i++) {
        let p = (i/w)*cyc;
        waveformData[s+i] = ((p-Math.floor(p)) < dut) ? 4095 : 0;
    }
    drawArbCanvas();
});
document.getElementById('btnArbToolSine').addEventListener('click', () => {
    const cyc = parseFloat(document.getElementById('arb_cycles').value);
    let s=0, e=CANVAS_WIDTH-1;
    if(selStart!==null && selEnd!==null) { s=Math.min(selStart,selEnd); e=Math.max(selStart,selEnd); }
    let w = e-s+1;
    for(let i=0; i<w; i++) {
        let val = 2048 + 2047 * Math.sin((i/w)*cyc*2*Math.PI);
        waveformData[s+i] = Math.round(val);
    }
    drawArbCanvas();
});
document.getElementById('btnSetSel').addEventListener('click', () => {
    const val = parseInt(document.getElementById('sel_val').value);
    let s=0, e=CANVAS_WIDTH-1;
    if(selStart!==null && selEnd!==null) { s=Math.min(selStart,selEnd); e=Math.max(selStart,selEnd); }
    for(let i=s; i<=e; i++) waveformData[i] = val;
    drawArbCanvas();
});

// --- Other Tools Logic (Measure, Sweep, etc) ---

// Helper
async function runSeq(modeReg, actionCode) {
    jds.stopPolling = true;
    await jds.writeReg(32, "0,0,0,0"); // Stop
    await jds.writeReg(33, modeReg); // Set Mode
    await jds.writeReg(32, actionCode); // Start
    jds.stopPolling = false;
}

// Measure
document.getElementById('btnReadMeas').addEventListener('click', async () => {
    jds.stopPolling = true;
    const mode = document.getElementById('meas_mode').value;
    const coup = document.getElementById('meas_coup').value;
    const gate = Math.round(parseFloat(document.getElementById('meas_gate').value) * 100) / 100;

    await jds.writeReg(38, mode);
    await jds.writeReg(36, coup);
    await jds.writeReg(37, Math.round(gate * 100)); // Gate*100
    
    // Attempt to read results? 
    document.getElementById('meas_results').innerText = "Config Sent.";
    jds.stopPolling = false;
});

// Counter
document.getElementById('btnCntStart').addEventListener('click', () => {
    const coup = document.getElementById('cnt_coup').value;
    jds.writeReg(36, coup);
    runSeq(5, "1,0,0,0");
});
document.getElementById('btnCntStop').addEventListener('click', () => jds.writeReg(32, "0,0,0,0"));
document.getElementById('btnCntReset').addEventListener('click', () => jds.writeReg(39, 0));
document.getElementById('btnReadCnt').addEventListener('click', async () => {
    const val = await jds.readReg(39); 
    document.getElementById('cnt_val').innerText = val || "--";
});

// Sweep
document.getElementById('btnSweepStart').addEventListener('click', async () => {
    jds.stopPolling = true;
    const ch = document.getElementById('sweep_ch').value;
    const mode = document.getElementById('sweep_mode').value;
    const dir = document.getElementById('sweep_dir').value;
    const time = document.getElementById('sweep_time').value;
    const start = document.getElementById('sweep_start_f').value;
    const end = document.getElementById('sweep_end_f').value;
    
    await jds.writeReg(44, mode);
    await jds.writeReg(43, dir);
    await jds.writeReg(42, Math.round(parseFloat(time)*10));
    await jds.writeReg(40, Math.round(parseFloat(start)*100));
    await jds.writeReg(41, Math.round(parseFloat(end)*100));
    
    const modeReg = (ch === "1") ? 6 : 7;
    await jds.writeReg(33, modeReg);
    await jds.writeReg(32, "0,1,0,0");
    jds.stopPolling = false;
});
document.getElementById('btnSweepStop').addEventListener('click', () => jds.writeReg(32, "0,0,0,0"));

// Pulse
document.getElementById('btnPulseStart').addEventListener('click', async () => {
    jds.stopPolling = true;
    const w = document.getElementById('pulse_width').value;
    const p = document.getElementById('pulse_period').value;
    const o = document.getElementById('pulse_off').value;
    const a = document.getElementById('pulse_amp').value;
    
    await jds.writeReg(45, Math.round(w)+",0");
    await jds.writeReg(46, Math.round(p)+",0");
    await jds.writeReg(47, o);
    await jds.writeReg(48, Math.round(parseFloat(a)*100));
    
    await jds.writeReg(33, 8); // Pulse Mode
    await jds.writeReg(32, "1,0,1,1");
    jds.stopPolling = false;
});
document.getElementById('btnPulseStop').addEventListener('click', () => jds.writeReg(32, "0,0,0,0"));

// Burst
document.getElementById('btnBurstStart').addEventListener('click', async () => {
    jds.stopPolling = true;
    const mode = document.getElementById('burst_mode').value;
    const num = document.getElementById('burst_num').value;
    
    await jds.writeReg(50, mode);
    await jds.writeReg(49, num);
    
    await jds.writeReg(33, 9); // Burst Mode
    await jds.writeReg(32, "1,0,0,1");
    jds.stopPolling = false;
});
document.getElementById('btnBurstStop').addEventListener('click', () => jds.writeReg(32, "0,0,0,0"));

// System
document.getElementById('sys_sound').addEventListener('change', (e) => jds.writeReg(51, e.target.value));
document.getElementById('sys_lang').addEventListener('change', (e) => jds.writeReg(53, e.target.value));
document.getElementById('sys_bright').addEventListener('change', (e) => {
    document.getElementById('sys_bright_val').innerText = e.target.value;
    jds.writeReg(52, e.target.value);
});

// Debug
document.getElementById('btnDbgRead').addEventListener('click', async () => {
    const reg = document.getElementById('dbg_reg').value;
    const val = await jds.readReg(reg);
    document.getElementById('dbg_val').value = val !== null ? val : "Err";
});
document.getElementById('btnDbgWrite').addEventListener('click', async () => {
    const reg = document.getElementById('dbg_reg').value;
    const val = document.getElementById('dbg_val').value;
    await jds.writeReg(reg, val);
});

log("App Loaded.");
