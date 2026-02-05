class SignalGenUI {
    constructor(containerId, options = {}) {
        this.container = document.getElementById(containerId);
        this.channelId = options.channelId || 1; // 1 or 2
        this.maxArbNum = options.maxArbNum || 60; // Default to 60
        
        // Match JDS6600 Waveform List
        // 0-16 are built-in
        this.builtInWaves = [
            'SINE', 'SQUARE', 'PULSE', 'TRIANGLE', 'PARTIALSINE',
            'CMOS', 'DC', 'HALF-WAVE', 'FULL-WAVE', 'POS-LADDER',
            'NEG-LADDER', 'NOISE', 'EXP-RIZE', 'EXP-DECAY',
            'MULTI-TONE', 'SINC', 'LORENZ'
        ];
        
        // Generate Arb names with "Arbitrary" prefix
        this.arbWaves = [];
        for(let i=1; i<=this.maxArbNum; i++) {
            this.arbWaves.push(`Arbitrary${i < 10 ? '0'+i : i}`);
        }

        this.waveforms = [...this.builtInWaves, ...this.arbWaves];
        
        // Store arbitrary data (mock default, will be overwritten by app)
        this.arbitraryData = {}; 

        this.state = {
            enabled: true,
            waveform: 'SINE',
            frequency: 1000,
            amplitude: 5.0,
            offset: 0.0,
            duty: 50.0,
            phase: 0.0, // Added for CH2
            ...options
        };

        this.selection = {
            active: false,
            type: null,
            indices: []
        };
        
        // Debounce & Scroll State
        this.writeTimer = null;
        this.wheelAccumulator = 0;
        this.wheelThreshold = 100; // Sensitivity threshold

        this.listeners = {};
        this.initDOM();
        this.attachGlobalEvents();
        this.renderAll();
    }

    initDOM() {
        const labelText = `CH${this.channelId}=`;

        this.container.innerHTML = `
        <div class="sg-container">
            <div class="header-row">
                <div class="channel-label"><span class="channel-dot">&#9679;</span>${labelText}</div>
                <div class="waveform-selector" id="ui-wave-${this.channelId}">
                    <span class="wave-arrows">&lt; &gt;</span>
                    <span id="ui-wave-text-${this.channelId}" style="font-size: 1.8rem;">SINE</span>
                </div>
                <div class="on-switch" id="ui-switch-${this.channelId}">ON</div>
            </div>
            <div class="big-display-row">
                <div class="digit-container" id="ui-freq-digits-${this.channelId}"></div>
                <div class="unit-label">Hz</div>
            </div>
            <div class="big-display-row">
                <div class="digit-container" id="ui-ampl-digits-${this.channelId}"></div>
                <div class="unit-label">V</div>
            </div>
            <div class="bottom-section">
                <div class="sub-params">
                    <div class="param-block">
                        <span class="param-label">OFFS:</span>
                        <span class="digit-container" id="ui-offs-digits-${this.channelId}"></span>
                    </div>
                    <div class="param-block">
                        <span class="param-label">DUTY:</span>
                        <span class="digit-container" id="ui-duty-digits-${this.channelId}"></span>
                        <span class="param-symbol">%</span>
                    </div>
                    ${this.channelId === 2 ? `
                    <div class="param-block">
                        <span class="param-label">PHSE:</span>
                        <span class="digit-container" id="ui-phase-digits-${this.channelId}"></span>
                        <span class="param-symbol">&deg;</span>
                    </div>
                    ` : ''}
                </div>
                <canvas id="ui-canvas-${this.channelId}" width="200" height="120"></canvas>
            </div>
        </div>
        `;

        this.els = {
            wave: document.getElementById(`ui-wave-${this.channelId}`),
            waveText: document.getElementById(`ui-wave-text-${this.channelId}`),
            switch: document.getElementById(`ui-switch-${this.channelId}`),
            freqContainer: document.getElementById(`ui-freq-digits-${this.channelId}`),
            amplContainer: document.getElementById(`ui-ampl-digits-${this.channelId}`),
            offsContainer: document.getElementById(`ui-offs-digits-${this.channelId}`),
            dutyContainer: document.getElementById(`ui-duty-digits-${this.channelId}`),
            phaseContainer: document.getElementById(`ui-phase-digits-${this.channelId}`), // Can be null for CH1
            canvas: document.getElementById(`ui-canvas-${this.channelId}`),
            ctx: document.getElementById(`ui-canvas-${this.channelId}`).getContext('2d')
        };

        this.els.switch.onclick = () => this.toggleEnable();

        let dragStartX = 0;
        let isDraggingWave = false;

        this.els.wave.addEventListener('mousedown', (e) => {
            isDraggingWave = true;
            dragStartX = e.clientX;
            document.body.style.cursor = 'ew-resize';
        });

        // Waveform Scroll
        this.els.wave.addEventListener('wheel', (e) => {
            e.preventDefault();
            this.wheelAccumulator += e.deltaY;
            if (Math.abs(this.wheelAccumulator) > this.wheelThreshold) {
                const direction = this.wheelAccumulator > 0 ? 1 : -1;
                this.cycleWaveform(direction);
                this.wheelAccumulator = 0;
            }
        }, { passive: false });

        window.addEventListener('mouseup', () => {
            isDraggingWave = false;
            this.isDraggingDigit = false;
            document.body.style.cursor = 'default';
        });

        window.addEventListener('mousemove', (e) => {
            if (isDraggingWave) {
                const delta = e.clientX - dragStartX;
                if (Math.abs(delta) > 40) {
                    const direction = delta > 0 ? 1 : -1;
                    this.cycleWaveform(direction);
                    dragStartX = e.clientX;
                }
            }
            if (this.isDraggingDigit) this.handleDigitDrag(e.clientY);
        });
    }
    
    // --- Debounced Emit ---
    queueEmit(key, val) {
        // Clear pending write
        if (this.writeTimer) clearTimeout(this.writeTimer);
        
        // Schedule new write
        this.writeTimer = setTimeout(() => {
            this.emit('change', { k: key, v: val });
            this.writeTimer = null;
        }, 200); // 200ms debounce
    }

    renderAll() {
        // Truncate waveform name if too long for display?
        // With "ArbitraryXX", it fits.
        this.els.waveText.innerText = this.state.waveform;
        
        if (this.state.enabled) {
            this.els.switch.classList.add('active');
            this.els.switch.innerText = "ON";
        } else {
            this.els.switch.classList.remove('active');
            this.els.switch.innerText = "OFF";
        }

        this.renderDigits(this.els.freqContainer, this.state.frequency, 'freq', {
            totalDigits: 8,
            decimals: 2
        });

        this.renderDigits(this.els.amplContainer, this.state.amplitude, 'ampl', {
            totalDigits: 2,
            decimals: 3
        });

        this.renderDigits(this.els.offsContainer, this.state.offset, 'offs', {
            totalDigits: 1,
            decimals: 2,
            allowNegative: true
        });

        this.renderDigits(this.els.dutyContainer, this.state.duty, 'duty', {
            totalDigits: 2,
            decimals: 1
        });

        if (this.els.phaseContainer) {
            this.renderDigits(this.els.phaseContainer, this.state.phase, 'phase', {
                totalDigits: 3,
                decimals: 1
            });
        }

        this.drawGraph();
    }

    renderDigits(container, value, type, config) {
        if(!container) return;
        container.innerHTML = '';
        
        let sign = '';
        let absVal = value;
        if (config.allowNegative) {
            sign = value < 0 ? '-' : '+';
            absVal = Math.abs(value);
        }

        let numStr = absVal.toFixed(config.decimals);
        const [intPart, decPart] = numStr.split('.');
        
        let paddedInt = intPart.padStart(config.totalDigits, '0');

        if (config.allowNegative) {
            const signSpan = document.createElement('span');
            signSpan.className = 'digit';
            signSpan.innerText = sign;
            signSpan.style.marginRight = '5px';
            signSpan.onmousedown = (e) => {
                e.preventDefault();
                if (type === 'offs') this.setOffset(this.state.offset * -1);
            };
            container.appendChild(signSpan);
        }

        let power = config.totalDigits - 1;
        for (let i = 0; i < paddedInt.length; i++) {
            if (type === 'freq' && (paddedInt.length - i) % 3 === 0 && i !== 0) this.createSeparator(container, "'");
            this.createDigitSpan(container, paddedInt[i], type, power--);
        }

        if (config.decimals > 0) {
            this.createSeparator(container, ".");
            for (let i = 0; i < decPart.length; i++) this.createDigitSpan(container, decPart[i], type, (i + 1) * -1);
        }
    }

    createDigitSpan(container, char, type, power) {
        const span = document.createElement('span');
        span.className = 'digit';
        span.innerText = char;
        if (this.selection.type === type && this.selection.indices.includes(power)) span.classList.add('selected');
        
        span.onmousedown = (e) => this.handleDigitMouseDown(e, type, power);
        
        // Mouse Wheel Support
        span.addEventListener('wheel', (e) => {
            e.preventDefault();
            this.selection.type = type;
            this.selection.indices = [power];
            this.renderAll(); // Updates selection immediately
            
            // Velocity / Sensitivity
            this.wheelAccumulator += e.deltaY;
            if (Math.abs(this.wheelAccumulator) > this.wheelThreshold) {
                const direction = this.wheelAccumulator > 0 ? -1 : 1; // Scroll UP (neg delta) = Increase
                this.modifyValue(direction);
                this.wheelAccumulator = 0;
            }
        }, { passive: false });

        container.appendChild(span);
    }

    createSeparator(container, char) {
        const span = document.createElement('span');
        span.className = 'separator';
        span.innerText = char;
        container.appendChild(span);
    }

    handleDigitMouseDown(e, type, power) {
        e.preventDefault();
        e.stopPropagation();
        this.emit('activated', null);

        if (e.shiftKey && this.selection.type === type && this.selection.indices.length > 0) {
            const last = this.selection.indices[this.selection.indices.length - 1];
            this.selection.indices = [];
            for (let p = Math.min(last, power); p <= Math.max(last, power); p++) this.selection.indices.push(p);
        } else {
            this.selection.type = type;
            this.selection.indices = [power];
        }
        
        this.isDraggingDigit = true;
        this.dragStartY = e.clientY;
        this.renderAll();
    }

    handleDigitDrag(currentY) {
        const deltaY = this.dragStartY - currentY;
        const threshold = 15;

        if (Math.abs(deltaY) > threshold) {
            this.modifyValue((deltaY > 0 ? 1 : -1) * Math.floor(Math.abs(deltaY) / threshold));
            this.dragStartY = currentY;
        }
    }

    modifyValue(steps) {
        if (!this.selection.type) return;

        const type = this.selection.type;
        const minPower = Math.min(...this.selection.indices);
        const increment = steps * Math.pow(10, minPower);

        let newVal;

        switch (type) {
            case 'freq':
                newVal = Math.max(0, Math.min(60000000.00, this.state.frequency + increment));
                this.setFrequency(newVal);
                break;
            case 'ampl':
                newVal = Math.max(0, Math.min(20.0, this.state.amplitude + increment));
                this.setAmplitude(newVal);
                break;
            case 'offs':
                newVal = Math.max(-9.99, Math.min(9.99, this.state.offset + increment));
                this.setOffset(newVal);
                break;
            case 'duty':
                newVal = Math.max(0.0, Math.min(100.0, this.state.duty + increment));
                this.setDuty(newVal);
                break;
            case 'phase':
                newVal = Math.max(0.0, Math.min(360.0, this.state.phase + increment));
                this.setPhase(newVal);
                break;
        }
    }
    
    // External Input Handler (Keyboard)
    handleDigitInput(num) {
         if (!this.selection.active && this.selection.indices.length === 0) return;
         
         const type = this.selection.type;
         const currentPower = Math.max(...this.selection.indices);
         
         let currentVal;
         if (type === 'freq') currentVal = this.state.frequency;
         else if (type === 'ampl') currentVal = this.state.amplitude;
         else if (type === 'offs') currentVal = Math.abs(this.state.offset);
         else if (type === 'duty') currentVal = this.state.duty;
         else if (type === 'phase') currentVal = this.state.phase;

         const mag = Math.pow(10, currentPower);
         let newVal = (currentVal - (Math.floor((currentVal / mag) % 10) * mag)) + (num * mag);

         if (type === 'offs' && this.state.offset < 0) newVal *= -1;

         if (type === 'freq') this.setFrequency(newVal);
         else if (type === 'ampl') this.setAmplitude(newVal);
         else if (type === 'offs') this.setOffset(newVal);
         else if (type === 'duty') this.setDuty(newVal);
         else if (type === 'phase') this.setPhase(newVal);

         const nextPower = currentPower - 1;
         const minPowers = { freq: -2, ampl: -3, offs: -2, duty: -1, phase: -1 };
         
         if (nextPower >= minPowers[type]) {
             this.selection.indices = [nextPower];
             this.renderAll();
         }
    }
    
    clearSelection() {
        this.selection.indices = [];
        this.renderAll();
    }

    attachGlobalEvents() {
        document.addEventListener('keydown', (e) => {
            if (this.selection.indices.length === 0) return;
            
            if (e.key >= '0' && e.key <= '9') {
                this.handleDigitInput(parseInt(e.key));
            }
            if (e.key === 'ArrowUp') this.modifyValue(1);
            if (e.key === 'ArrowDown') this.modifyValue(-1);
        });

        document.addEventListener('mousedown', (e) => {
             if (!e.target.closest('.digit') && this.container.contains(e.target)) {
                  this.selection.indices = [];
                  this.renderAll();
             } else if (!this.container.contains(e.target) && e.target.closest('.digit') === null) {
                 this.selection.indices = [];
                 this.renderAll();
             }
        });
    }

    // -- Setters (Emit change events) --

    setFrequency(v, quiet=false) {
        if(v < 0) v = 0;
        this.state.frequency = v;
        if(!quiet) this.queueEmit('freq', v);
        this.renderAll();
    }

    setAmplitude(v, quiet=false) {
        if(v < 0) v = 0;
        this.state.amplitude = v;
        if(!quiet) this.queueEmit('ampl', v);
        this.renderAll();
    }

    setOffset(v, quiet=false) {
        this.state.offset = v;
        if(!quiet) this.queueEmit('offs', v);
        this.renderAll();
    }

    setDuty(v, quiet=false) {
        if(v < 0) v = 0;
        if(v > 100) v = 100;
        this.state.duty = v;
        if(!quiet) this.queueEmit('duty', v);
        this.renderAll();
    }

    setPhase(v, quiet=false) {
        if(v < 0) v = 0;
        this.state.phase = v;
        if(!quiet) this.queueEmit('phase', v);
        this.renderAll();
    }

    toggleEnable(quiet=false) {
        this.state.enabled = !this.state.enabled;
        if(!quiet) this.emit('change', { k: 'enabled', v: this.state.enabled }); // Immediate for toggle? Or debounce too? Usually immediate is better for switches.
        this.renderAll();
    }
    
    // Explicit enable setter for external sync
    setEnabled(val, quiet=false) {
        this.state.enabled = !!val;
        if(!quiet) this.emit('change', { k: 'enabled', v: this.state.enabled });
        this.renderAll();
    }

    cycleWaveform(dir) {
        let idx = this.waveforms.indexOf(this.state.waveform);
        idx += dir;
        if (idx >= this.waveforms.length) idx = 0;
        if (idx < 0) idx = this.waveforms.length - 1;
        this.setWaveform(this.waveforms[idx]);
    }

    setWaveform(type, quiet=false) {
        // If type is index, convert to string
        if(typeof type === 'number') {
            // Check if it matches built-in
            if (type < this.builtInWaves.length) type = this.builtInWaves[type];
            else if (type >= 101 && type <= 100 + this.arbWaves.length) type = this.arbWaves[type - 101];
            else type = 'SINE'; // Fallback
        }
        
        this.state.waveform = type;
        if(!quiet) this.queueEmit('wave', type);
        this.renderAll();
    }
    
    getWaveformIndex(name) {
        const idx = this.builtInWaves.indexOf(name);
        if (idx !== -1) return idx;
        const arbIdx = this.arbWaves.indexOf(name);
        if (arbIdx !== -1) return 101 + arbIdx;
        return 0;
    }

    setArbitraryData(name, data) {
        // data should be array-like of 2048 points
        if (data.length === 2048) {
            this.arbitraryData[name] = data;
            if(this.state.waveform === name) this.drawGraph();
        }
    }
    
    // For updating list dynamic
    updateMaxArb(num) {
        if(num === this.maxArbNum) return;
        this.maxArbNum = num;
        this.arbWaves = [];
        for(let i=1; i<=this.maxArbNum; i++) {
            this.arbWaves.push(`Arbitrary${i < 10 ? '0'+i : i}`);
        }
        this.waveforms = [...this.builtInWaves, ...this.arbWaves];
    }

    on(e, cb) {
        if (!this.listeners[e]) this.listeners[e] = [];
        this.listeners[e].push(cb);
    }

    emit(e, d) {
        if (this.listeners[e]) this.listeners[e].forEach(cb => cb(d));
    }

    drawGraph() {
        const ctx = this.els.ctx;
        const w = this.els.canvas.width;
        const h = this.els.canvas.height;
        const cy = h / 2;

        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, w, h);

        ctx.strokeStyle = '#0000FF';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, h);
        ctx.moveTo(0, cy);
        ctx.lineTo(w, cy);
        ctx.stroke();

        if (!this.state.enabled) return;

        ctx.strokeStyle = '#FFFF00';
        ctx.lineWidth = 2;
        ctx.beginPath();

        const type = this.state.waveform;
        const duty = this.state.duty / 100;
        const maxH = (h / 2) - 4;

        // Periods logic
        const onePeriodWaves = [
            'HALF-WAVE', 'FULL-WAVE', 'POS-LADDER', 'NEG-LADDER',
            'SINC', 'LORENZ', 'MULTI-TONE', 'EXP-RIZE', 'EXP-DECAY'
        ];
        const periods = (onePeriodWaves.includes(type) || type.startsWith('Arbitrary')) ? 1 : 2;

        if (type.startsWith('Arbitrary')) {
            const data = this.arbitraryData[type];
            // If we have data, draw it
            if(data) {
                for (let x = 0; x < w; x++) {
                    const idx = Math.floor((x / w) * 2048);
                    // data is 0-4095. 2048 is 0.
                    const norm = (data[idx] - 2048) / 2048; 
                    const y = cy - (norm * maxH);
                    x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
                }
            } else {
                 // Draw flat line if no data yet
                 ctx.moveTo(0, cy);
                 ctx.lineTo(w, cy);
            }
        } else {
            for (let x = 0; x < w; x++) {
                let phase = (x / w) * periods;
                // Add Phase shift for CH2? 
                if (this.channelId === 2) {
                     phase += (this.state.phase / 360);
                }
                
                let t = phase * 2 * Math.PI;
                let p = phase % 1; 
                // Fix negative mod if phase shift pushes it back? JS % operator keeps sign.
                if (p < 0) p += 1;

                let val = 0;

                switch (type) {
                    case 'SINE': val = Math.sin(t); break;
                    case 'SQUARE': val = Math.sin(t) > 0 ? 1 : -1; break;
                    case 'PULSE': val = p < duty ? 1 : -1; break;
                    case 'TRIANGLE':
                        if (p < duty) val = -1 + 2 * (p / duty);
                        else val = 1 - 2 * ((p - duty) / (1 - duty));
                        break;
                    case 'PARTIALSINE':
                        let skewP;
                        if (p < duty) skewP = 0.5 * (p / duty);
                        else skewP = 0.5 + 0.5 * ((p - duty) / (1 - duty));
                        val = Math.sin(skewP * 2 * Math.PI);
                        break;
                    case 'CMOS': val = (p < duty) ? 1 : 0; break;
                    case 'DC': val = 0; break;
                    case 'HALF-WAVE': val = Math.max(0, Math.sin(t)); break;
                    case 'FULL-WAVE': val = Math.abs(Math.sin(t)); break;
                    case 'POS-LADDER': val = -1 + 2 * (Math.floor(p * 10) / 10); break;
                    case 'NEG-LADDER': val = 1 - 2 * (Math.floor(p * 10) / 10); break;
                    case 'NOISE': val = (Math.random() * 2) - 1; break;
                    case 'EXP-RIZE': val = -1 + 2 * (1 - Math.exp(-5 * p)); break;
                    case 'EXP-DECAY': val = -1 + 2 * Math.exp(-5 * p); break;
                    case 'MULTI-TONE': val = (Math.sin(t) + 0.5 * Math.sin(t * 3) + 0.25 * Math.sin(t * 5)) / 1.75; break;
                    case 'SINC':
                         let sx = (p - 0.5) * 10 * Math.PI;
                         if (sx === 0) val = 1; else val = (Math.sin(sx) / sx);
                         break;
                    case 'LORENZ':
                         let lx = (p - 0.5) * 12;
                         val = (-1 + 2 * (1 / (1 + lx * lx))) * 0.9;
                         break;
                }
                
                let y = cy - (val * maxH);
                if (x === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
        }
        ctx.stroke();
    }
}