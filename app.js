'use strict';
    // Se qualcuno incorpora l'app in una sua pagina (per far toccare pulsanti con l'inganno), non si avvia
    if (window.top !== window.self) {
        document.documentElement.innerHTML = '<body style="font-family:sans-serif;padding:20px">Apri l\'app da <a href="https://lucioros.github.io/Note/" target="_top">lucioros.github.io/Note</a></body>';
        throw new Error('App aperta dentro un\'altra pagina');
    }

    // ---------- MODELLO DATI ----------
    // categories: [{ id, name, subCategories: [{ id, name }] }]
    // notes:      un "contenitore" di prodotti per ogni negozio (o per la categoria, se non ha negozi)
    //             [{ id, categoryId, subCategoryId, listItems: [{ id, text, note, unit, qty }] }]
    // cart:       [{ itemId, quantity, unit, done }]
    // todos:      [{ id, text, date: 'AAAA-MM-GG' o '', time: 'HH:MM' o '', done, notified, gcal }]
    const STORAGE_KEY = 'spesaflow_data';
    const DAY = 86400000;
    const UNITS = [['', 'pz'], ['kg', 'kg'], ['g', 'g'], ['l', 'l'], ['conf.', 'conf.']];
    let categories = [];
    let notes = [];
    let cart = [];
    let todos = [];
    let gDeletes = [];   // eventi di Google Calendar da eliminare (attività cancellate nell'app)
    let visits = [];     // persone da visitare
    let expandedCategories = new Set();
    let expandedSubCategories = new Set();
    let searchQuery = '';
    let dataUpdatedAt = 0;   // momento dell'ultima modifica dei dati (serve alla sincronizzazione)

    // Sincronizzazione: chiave e archivio restano salvati solo in questo browser
    const SYNC_FILE = 'spesaflow_data.json';
    let sync = { token: '', gistId: '', base: 0, dirty: false, lastOk: 0 };
    let syncState = 'off', syncError = '', syncing = false, syncAgain = false, pushTimer = null;

    // ---------- UTILITÀ ----------
    function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* non importante */ } }

    let uidCounter = 0;
    function uid() {
        uidCounter = (uidCounter + 1) % 1000;
        return Date.now() * 1000 + uidCounter;
    }

    function esc(s) {
        if (s === null || s === undefined) return '';
        return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function plural(n) {
        return n + (n === 1 ? ' prodotto' : ' prodotti');
    }

    function pad2(n) { return String(n).padStart(2, '0'); }

    function norm(s) {
        return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    }

    function byText(a, b) {
        return a.localeCompare(b, 'it', { sensitivity: 'base' });
    }

    function sortItems(note) {
        note.listItems.sort((a, b) => byText(a.text, b.text));
    }

    function validUnit(u) {
        return UNITS.some(x => x[0] === u) ? u : '';
    }

    function validQty(q) {
        q = parseFloat(q);
        return (isNaN(q) || q <= 0) ? 1 : Math.round(q * 100) / 100;
    }

    function fmtNum(q) {
        return String(Math.round(q * 100) / 100).replace('.', ',');
    }

    // "×2" per i pezzi, "500 g" per le altre unità
    function fmtQty(q, unit) {
        return unit ? `${fmtNum(q)} ${unit}` : `×${fmtNum(q)}`;
    }

    function findItem(itemId) {
        for (let note of notes) {
            for (let item of note.listItems) {
                if (item.id === itemId) return { note, item };
            }
        }
        return null;
    }

    function sourceOf(note) {
        let cat = categories.find(c => c.id == note.categoryId);
        let sub = cat ? cat.subCategories.find(s => s.id == note.subCategoryId) : null;
        return {
            key: note.categoryId + '|' + (sub ? sub.id : 'null'),
            label: sub ? sub.name : (cat ? cat.name : 'Senza negozio')
        };
    }

    function getContainer(catId, subId, create) {
        let n = notes.find(n => n.categoryId == catId && n.subCategoryId == subId && (n.subCategoryId === null) === (subId === null));
        if (!n && create) {
            n = { id: uid(), type: 'list', listItems: [], categoryId: catId, subCategoryId: subId };
            notes.push(n);
        }
        return n || null;
    }

    // Un solo contenitore di prodotti per negozio: unisce le vecchie "liste" dello stesso negozio
    function ensureContainers() {
        let result = [];
        for (let cat of categories) {
            let subIds = cat.subCategories.map(s => s.id);
            let slots = new Map();
            for (let n of notes.filter(n => n.categoryId == cat.id)) {
                let sid = subIds.find(id => id == n.subCategoryId);
                if (sid === undefined) sid = null;
                n.subCategoryId = sid;
                if (slots.has(sid)) slots.get(sid).listItems.push(...n.listItems);
                else slots.set(sid, n);
            }
            for (let sid of subIds) {
                if (!slots.has(sid)) slots.set(sid, { id: uid(), type: 'list', listItems: [], categoryId: cat.id, subCategoryId: sid });
            }
            if (!subIds.length && !slots.has(null)) {
                slots.set(null, { id: uid(), type: 'list', listItems: [], categoryId: cat.id, subCategoryId: null });
            }
            if (subIds.length && slots.has(null) && !slots.get(null).listItems.length) slots.delete(null);
            slots.forEach(n => { sortItems(n); result.push(n); });
        }
        notes = result;
    }

    function payload() {
        return JSON.stringify({ categories, notes, cart, todos, gDeletes, visits, updatedAt: dataUpdatedAt });
    }

    // Scrive su questo dispositivo senza segnare una modifica
    function writeLocal() {
        try {
            localStorage.setItem(STORAGE_KEY, payload());
        } catch (e) {
            showToast('❌ Impossibile salvare: ' + e.message, 'error');
        }
    }

    // Salva una modifica fatta dall'utente (e la manda online, se la sincronizzazione è attiva)
    function save() {
        dataUpdatedAt = Date.now();
        writeLocal();
        if (syncOn()) {
            sync.dirty = true;
            saveSync();
            clearTimeout(pushTimer);
            pushTimer = setTimeout(syncNow, 2000);
        }
    }

    // Toglie dal carrello i prodotti che non esistono più e i doppioni
    function pruneCart() {
        let seen = new Set();
        cart = cart.filter(c => {
            if (seen.has(c.itemId) || !findItem(c.itemId)) return false;
            seen.add(c.itemId);
            return true;
        });
    }

    function commit() {
        ensureContainers();
        pruneCart();
        save();
        render();
        renderTodos();
    }

    // ---------- STATO APERTO/CHIUSO ----------
    function expandAll() {
        expandedCategories = new Set(categories.map(c => c.id));
        expandedSubCategories = new Set();
        categories.forEach(c => c.subCategories.forEach(s => expandedSubCategories.add(s.id)));
    }

    function saveUiState() {
        let cc = categories.filter(c => !expandedCategories.has(c.id)).map(c => c.id);
        let cs = [];
        categories.forEach(c => c.subCategories.forEach(s => { if (!expandedSubCategories.has(s.id)) cs.push(s.id); }));
        lsSet('spesaflow_ui', JSON.stringify({ cc, cs }));
    }

    function loadUiState() {
        expandAll();
        try {
            let u = JSON.parse(lsGet('spesaflow_ui') || '{}') || {};
            (u.cc || []).forEach(id => expandedCategories.delete(id));
            (u.cs || []).forEach(id => expandedSubCategories.delete(id));
        } catch (e) { /* resta tutto aperto */ }
    }

    // Sistema i dati caricati (anche quelli salvati dalle versioni precedenti)
    function normalizeData() {
        if (!Array.isArray(categories)) categories = [];
        if (!Array.isArray(notes)) notes = [];
        if (!Array.isArray(cart)) cart = [];
        if (!Array.isArray(todos)) todos = [];

        categories = categories.filter(c => c);
        categories.forEach(c => {
            if (!Array.isArray(c.subCategories)) c.subCategories = [];
            c.subCategories = c.subCategories.filter(s => s);
            c.name = String(c.name === undefined || c.name === null ? '' : c.name);
        });

        notes = notes.filter(n => n && categories.some(c => c.id == n.categoryId));
        notes.forEach(n => {
            n.type = 'list';
            if (!Array.isArray(n.listItems)) n.listItems = [];
            if (n.subCategoryId === undefined) n.subCategoryId = null;
            n.listItems = n.listItems.filter(it => it && it.text !== undefined && it.text !== null);
            n.listItems.forEach(it => {
                it.text = String(it.text);
                if (!it.id) it.id = uid();
                it.note = it.note ? String(it.note) : '';
                it.unit = validUnit(it.unit);
                it.qty = validQty(it.qty);
            });
        });

        // Carrello nel vecchio formato (lista + posizione) -> nuovo formato (itemId)
        cart = cart.filter(c => c).map(c => {
            let quantity = validQty(c.quantity);
            if (c.itemId) return { itemId: c.itemId, quantity, unit: validUnit(c.unit), done: !!c.done };
            let n = notes.find(n => n.id == c.noteId);
            if (!n) return null;
            let item = n.listItems.find(it => it.text === c.product) || n.listItems[c.itemIdx];
            if (!item) return null;
            return { itemId: item.id, quantity, unit: '', done: false };
        }).filter(c => c);

        notes.forEach(n => n.listItems.forEach(it => { delete it.inCart; }));
        ensureContainers();
        pruneCart();

        // Cose da fare
        todos = todos
            .filter(t => t && t.text !== undefined && t.text !== null && String(t.text).trim())
            .map(t => {
                let date = /^\d{4}-\d{2}-\d{2}$/.test(t.date) ? t.date : '';
                return {
                    id: t.id || uid(),
                    text: String(t.text),
                    date,
                    time: (date && /^\d{2}:\d{2}$/.test(t.time)) ? t.time : '',
                    done: !!t.done,
                    gcal: !!t.gcal,                                   // inviata col vecchio pulsante (copia non collegata)
                    gEventId: t.gEventId ? String(t.gEventId) : '',   // evento collegato su Google Calendar
                    gSynced: t.gSynced ? String(t.gSynced) : '',      // versione dell'evento all'ultimo allineamento
                    gSkip: !!t.gSkip,                                 // da non mettere su Google Calendar
                    mod: Number(t.mod) || 0,                          // ultima modifica fatta nell'app
                    rem: normRem(t.rem),                              // notifiche: null = predefinite di Google
                    place: t.place ? String(t.place) : '',            // luogo (va nel campo "luogo" di Google Calendar)
                    visitId: Number(t.visitId) || 0                   // persona da visitare collegata
                };
            });
        if (!Array.isArray(gDeletes)) gDeletes = [];
        gDeletes = gDeletes.filter(x => typeof x === 'string' && x);

        // Visite
        if (!Array.isArray(visits)) visits = [];
        let coord = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
        visits = visits
            .filter(v => v && String(v.name || '').trim())
            .map(v => ({
                id: Number(v.id) || uid(),
                name: String(v.name).trim(),
                address: v.address ? String(v.address) : '',
                phone: v.phone ? String(v.phone) : '',
                lat: coord(v.lat),
                lng: coord(v.lng),
                mapsUrl: /^https?:\/\//i.test(String(v.mapsUrl || '')) ? String(v.mapsUrl) : '',
                notes: v.notes ? String(v.notes) : '',
                log: (Array.isArray(v.log) ? v.log : [])
                    .filter(e => e && /^\d{4}-\d{2}-\d{2}$/.test(e.date))
                    .map(e => ({ id: Number(e.id) || uid(), date: e.date, text: e.text ? String(e.text) : '' })),
                todoId: Number(v.todoId) || 0,
                created: Number(v.created) || Date.now()
            }));
        visits.forEach(v => { if (v.lat === null || v.lng === null) { v.lat = null; v.lng = null; } });
    }

    function loadDefaults() {
        categories = [
            { id: 1, name: "🛒 Supermercati", subCategories: [{ id: 101, name: "Eurospin" }, { id: 102, name: "Lidl" }, { id: 103, name: "Conad" }] },
            { id: 2, name: "🏠 Casa", subCategories: [{ id: 201, name: "Pulizie" }] }
        ];
        notes = [
            { id: 1001, listItems: [{ text: "🥛 Latte" }, { text: "🍞 Pane" }, { text: "🧀 Formaggini" }], categoryId: 1, subCategoryId: 101 },
            { id: 1002, listItems: [{ text: "🥩 Pollo" }, { text: "🥬 Insalata" }], categoryId: 1, subCategoryId: 102 },
            { id: 1003, listItems: [{ text: "🧴 Detersivo" }, { text: "🧹 Spazzolone" }], categoryId: 2, subCategoryId: 201 }
        ];
        cart = [];
        todos = [];
        gDeletes = [];
        visits = [];
        normalizeData();
        expandAll();
        saveUiState();
    }

    // ---------- TOAST ----------
    function showToast(message, type = '') {
        let existing = document.querySelector('.toast');
        if (existing) existing.remove();
        let toast = document.createElement('div');
        toast.className = 'toast ' + type;
        toast.textContent = message;
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 3500);
    }

    // ---------- FINESTRA (modale) ----------
    function openModal(html) {
        let existing = document.querySelector('.qty-modal-overlay');
        if (existing) existing.remove();
        let overlay = document.createElement('div');
        overlay.className = 'qty-modal-overlay';
        overlay.innerHTML = `<div class="qty-modal">${html}</div>`;
        document.body.appendChild(overlay);
        overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
        return overlay;
    }

    // ---------- BACKUP ----------
    function downloadFile(content, type, name) {
        let blob = new Blob([content], { type });
        let url = URL.createObjectURL(blob);
        let link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function backupData() {
        try {
            let data = { categories, notes, cart, todos, gDeletes, visits, version: '3.2', exportedAt: new Date().toISOString() };
            downloadFile(JSON.stringify(data, null, 2), 'application/json', `attivita-spesa-visite_backup_${new Date().toISOString().slice(0, 10)}.json`);
            lsSet('spesaflow_last_backup', String(Date.now()));
            renderBackupBanner();
            showToast('✅ Backup creato con successo!', 'success');
        } catch (e) {
            showToast('❌ Errore durante il backup: ' + e.message, 'error');
        }
    }

    // Promemoria: avvisa se l'ultimo backup ha più di 30 giorni
    function renderBackupBanner() {
        let el = document.getElementById('backupBanner');
        let now = Date.now();
        let first = Number(lsGet('spesaflow_first_use'));
        if (!first) { first = now; lsSet('spesaflow_first_use', String(now)); }
        let last = Number(lsGet('spesaflow_last_backup')) || 0;
        let snooze = Number(lsGet('spesaflow_backup_snooze')) || 0;
        let days = Math.floor((now - (last || first)) / DAY);
        // con la sincronizzazione che funziona (riuscita negli ultimi 7 giorni) il promemoria non serve
        let synced = syncOn() && sync.lastOk && now - sync.lastOk < 7 * DAY;
        if (synced || days < 30 || now < snooze) { el.style.display = 'none'; return; }
        el.style.display = '';
        el.innerHTML = `<span>💾 ${last ? `Ultimo backup ${days} giorni fa` : 'Non hai ancora fatto un backup'}: i dati sono salvati solo su questo dispositivo.</span>
            <span class="banner-actions">
                <button type="button" data-bk="do">Fai backup</button>
                <button type="button" data-bk="later">Più tardi</button>
            </span>`;
    }
    document.getElementById('backupBanner').onclick = (e) => {
        let b = e.target.closest('[data-bk]');
        if (!b) return;
        if (b.dataset.bk === 'do') backupData();
        else { lsSet('spesaflow_backup_snooze', String(Date.now() + 7 * DAY)); renderBackupBanner(); }
    };

    // ---------- RIPRISTINO ----------
    function restoreData(file) {
        let reader = new FileReader();
        reader.onload = function (e) {
            try {
                let data = JSON.parse(e.target.result);
                if (!data || !Array.isArray(data.categories) || !Array.isArray(data.notes)) {
                    showToast('❌ File non valido: dati mancanti', 'error');
                    return;
                }
                if (!confirm('⚠️ Questo sovrascriverà tutti i dati correnti. Continuare?')) return;
                categories = data.categories;
                notes = data.notes;
                cart = Array.isArray(data.cart) ? data.cart : [];
                if (Array.isArray(data.todos)) todos = data.todos;   // i backup vecchi non le contengono: restano quelle attuali
                if (Array.isArray(data.gDeletes)) gDeletes = data.gDeletes;
                if (Array.isArray(data.visits)) visits = data.visits;   // i backup vecchi non le contengono: restano quelle attuali
                normalizeData();
                expandAll();
                saveUiState();
                commit();
                showToast('✅ Dati ripristinati con successo!', 'success');
            } catch (err) {
                showToast('❌ Errore durante il ripristino: ' + err.message, 'error');
            }
        };
        reader.onerror = () => showToast('❌ Impossibile leggere il file', 'error');
        reader.readAsText(file);
    }

    // ---------- CATEGORIE E NEGOZI ----------
    function addCategory() {
        let id = uid();
        categories.push({ id, name: "Nuova categoria", subCategories: [] });
        expandedCategories.add(id);
        commit();
    }

    function updateCategory(id, name) {
        let c = categories.find(c => c.id == id);
        if (c) c.name = name.trim() || c.name;
        commit();
    }

    function deleteCategory(id) {
        let c = categories.find(c => c.id == id);
        if (!c) return;
        if (!confirm(`🗑️ Eliminare la categoria "${c.name}" con tutti i suoi negozi e prodotti?`)) return;
        categories = categories.filter(c => c.id != id);
        notes = notes.filter(n => n.categoryId != id);
        expandedCategories.delete(id);
        commit();
        saveUiState();
    }

    function addSubCategory(catId) {
        let c = categories.find(c => c.id == catId);
        if (!c) return;
        let id = uid();
        c.subCategories.push({ id, name: "Nuovo negozio" });
        expandedSubCategories.add(id);
        expandedCategories.add(catId);
        commit();
        saveUiState();
    }

    function updateSubCategory(catId, subId, name) {
        let c = categories.find(c => c.id == catId);
        let s = c ? c.subCategories.find(s => s.id == subId) : null;
        if (s) s.name = name.trim() || s.name;
        commit();
    }

    function deleteSubCategory(catId, subId) {
        let c = categories.find(c => c.id == catId);
        let s = c ? c.subCategories.find(s => s.id == subId) : null;
        if (!s) return;
        let box = getContainer(catId, subId);
        let n = box ? box.listItems.length : 0;
        let msg = `🗑️ Eliminare il negozio "${s.name}"?` + (n ? `\nI suoi prodotti (${n}) verranno spostati in "Senza negozio".` : '');
        if (!confirm(msg)) return;
        c.subCategories = c.subCategories.filter(s => s.id != subId);
        expandedSubCategories.delete(subId);
        commit();   // ensureContainers sposta i prodotti rimasti in "Senza negozio"
        saveUiState();
    }

    function toggleCategory(catId) {
        if (expandedCategories.has(catId)) expandedCategories.delete(catId);
        else expandedCategories.add(catId);
        saveUiState();
        render();
    }

    function toggleSubCategory(subId) {
        if (expandedSubCategories.has(subId)) expandedSubCategories.delete(subId);
        else expandedSubCategories.add(subId);
        saveUiState();
        render();
    }

    // ---------- PRODOTTI ----------
    function focusNewInput(noteId) {
        let inp = document.getElementById(`newInput-${noteId}`);
        if (inp) inp.focus();
    }

    function addListItem(noteId, text) {
        let n = notes.find(n => n.id == noteId);
        text = text.trim();
        if (!n || !text) return;
        n.listItems.push({ id: uid(), text, note: '', unit: '', qty: 1 });
        commit();
        focusNewInput(noteId);   // così si possono scrivere più prodotti di fila
    }

    function removeListItem(itemId) {
        let found = findItem(itemId);
        if (!found) return;
        found.note.listItems = found.note.listItems.filter(it => it.id !== itemId);
        commit();
    }

    function updateListItemText(itemId, text) {
        let found = findItem(itemId);
        text = text.trim();
        if (found && text) found.item.text = text;
        commit();
    }

    function moveItem(itemId, catId, subId) {
        let found = findItem(itemId);
        if (!found) return;
        let target = getContainer(catId, subId, true);
        if (target === found.note) return;
        found.note.listItems = found.note.listItems.filter(it => it.id !== itemId);
        target.listItems.push(found.item);
    }

    // Tutti i posti in cui può stare un prodotto
    function destinations() {
        let list = [];
        for (let cat of categories) {
            if (!cat.subCategories.length) {
                list.push({ value: `${cat.id}|null`, label: cat.name, catId: cat.id, subId: null });
                continue;
            }
            for (let sub of cat.subCategories) {
                list.push({ value: `${cat.id}|${sub.id}`, label: `${cat.name} › ${sub.name}`, catId: cat.id, subId: sub.id });
            }
            if (getContainer(cat.id, null)) {
                list.push({ value: `${cat.id}|null`, label: `${cat.name} › Senza negozio`, catId: cat.id, subId: null });
            }
        }
        return list;
    }

    // Finestra "⋯" del prodotto: nota e spostamento in un altro negozio
    function showProductModal(itemId) {
        let found = findItem(itemId);
        if (!found) return;
        let dests = destinations();
        let current = `${found.note.categoryId}|${found.note.subCategoryId === null ? 'null' : found.note.subCategoryId}`;
        let overlay = openModal(`
            <h3>📦 <span class="product-name">${esc(found.item.text)}</span></h3>
            <div class="source-info">📌 ${esc(sourceOf(found.note).label)}</div>
            <label class="modal-field">Nota (facoltativa)
                <input type="text" class="m-note" value="${esc(found.item.note)}" placeholder="es. quello senza lattosio" maxlength="80">
            </label>
            ${dests.length > 1 ? `<label class="modal-field">Sposta in…
                <select class="m-dest">${dests.map(d => `<option value="${esc(d.value)}" ${d.value === current ? 'selected' : ''}>${esc(d.label)}</option>`).join('')}</select>
            </label>` : ''}
            <div class="modal-actions">
                <button class="btn-cancel" type="button">Annulla</button>
                <button class="btn-confirm" type="button">✅ Salva</button>
            </div>`);
        overlay.querySelector('.btn-cancel').onclick = () => overlay.remove();
        overlay.querySelector('.btn-confirm').onclick = () => {
            found.item.note = overlay.querySelector('.m-note').value.trim();
            let sel = overlay.querySelector('.m-dest');
            let moved = false;
            if (sel && sel.value !== current) {
                let d = dests.find(d => d.value === sel.value);
                if (d) { moveItem(itemId, d.catId, d.subId); moved = d.label; }
            }
            overlay.remove();
            commit();
            if (moved) showToast(`✅ Spostato in ${moved}`, 'success');
        };
    }

    // ---------- CARRELLO ----------
    // Un tocco: aggiunge con l'ultima quantità usata (la prima volta ×1)
    function quickAdd(itemId) {
        let found = findItem(itemId);
        if (!found) return;
        if (cart.some(c => c.itemId === itemId)) { showCartModal(itemId); return; }
        cart.push({ itemId, quantity: validQty(found.item.qty), unit: validUnit(found.item.unit), done: false });
        commit();
    }

    function setCart(itemId, quantity, unit) {
        let found = findItem(itemId);
        if (!found) return;
        if (quantity <= 0) {
            cart = cart.filter(c => c.itemId !== itemId);
            return;
        }
        quantity = validQty(quantity);
        unit = validUnit(unit);
        let entry = cart.find(c => c.itemId === itemId);
        if (entry) { entry.quantity = quantity; entry.unit = unit; }
        else cart.push({ itemId, quantity, unit, done: false });
        found.item.qty = quantity;   // ricordate per la prossima volta
        found.item.unit = unit;
    }

    function removeFromCart(itemId) {
        cart = cart.filter(c => c.itemId !== itemId);
        commit();
    }

    function toggleDone(itemId) {
        let entry = cart.find(c => c.itemId === itemId);
        if (!entry) return;
        entry.done = !entry.done;
        save();
        renderCart();
    }

    function clearCart() {
        cart = [];
        commit();
    }

    function finishShopping() {
        let taken = cart.filter(c => c.done).length;
        if (!taken) return;
        if (!confirm(`✅ Fine spesa: tolgo dal carrello i prodotti presi (${taken})?`)) return;
        cart = cart.filter(c => !c.done);
        commit();
        showToast(cart.length ? `✅ Fatto! Restano da prendere: ${plural(cart.length)}` : '✅ Spesa completata!', 'success');
    }

    // Carrello raggruppato per negozio: da prendere in alto, già presi in fondo
    function cartGroups(onlyOpen) {
        let groups = new Map();
        cart.forEach(entry => {
            if (onlyOpen && entry.done) return;
            let found = findItem(entry.itemId);
            if (!found) return;
            let src = sourceOf(found.note);
            if (!groups.has(src.key)) groups.set(src.key, { label: src.label, items: [] });
            groups.get(src.key).items.push({ entry, text: found.item.text, note: found.item.note || '' });
        });
        let sorted = [...groups.values()].sort((a, b) => byText(a.label, b.label));
        sorted.forEach(g => g.items.sort((a, b) => (a.entry.done - b.entry.done) || byText(a.text, b.text)));
        return sorted;
    }

    function renderCart() {
        let container = document.getElementById('cartItems');
        let count = document.getElementById('cartCount');
        let taken = cart.filter(c => c.done).length;
        count.textContent = taken ? `${taken}/${cart.length} presi` : plural(cart.length);
        document.getElementById('finishBtn').style.display = taken ? '' : 'none';
        document.getElementById('shareBtn').style.display = cart.length > taken ? '' : 'none';
        document.getElementById('clearCartBtn').style.display = cart.length ? '' : 'none';

        if (!cart.length) {
            container.innerHTML = '<div class="cart-empty">📋 Tocca 🛒 accanto a un prodotto per aggiungerlo</div>';
            return;
        }

        let html = '';
        for (let group of cartGroups(false)) {
            let groupTaken = group.items.filter(i => i.entry.done).length;
            let groupCount = groupTaken ? `${groupTaken}/${group.items.length} presi` : plural(group.items.length);
            html += `<div class="cart-group">
                        <div class="cart-group-header">
                            <span>📌 ${esc(group.label)}</span>
                            <span class="group-count">${groupCount}</span>
                        </div>
                        <div class="cart-group-items">`;
            for (let { entry, text, note } of group.items) {
                html += `<div class="cart-item ${entry.done ? 'done' : ''}">
                            <button class="item-check" type="button" data-cart-check="${entry.itemId}" aria-label="Segna come preso">${entry.done ? '✓' : ''}</button>
                            <div class="item-name" data-cart-check="${entry.itemId}">${esc(text)}${note ? `<span class="item-note">📝 ${esc(note)}</span>` : ''}</div>
                            <span class="item-qty" data-cart-qty="${entry.itemId}">${esc(fmtQty(entry.quantity, entry.unit))}</span>
                            <button class="btn-remove-cart" type="button" data-cart-remove="${entry.itemId}" aria-label="Togli dal carrello">✖</button>
                        </div>`;
            }
            html += `</div></div>`;
        }
        container.innerHTML = html;
    }

    document.getElementById('cartItems').onclick = (e) => {
        let el = e.target.closest('[data-cart-check],[data-cart-qty],[data-cart-remove]');
        if (!el) return;
        if (el.dataset.cartCheck) toggleDone(Number(el.dataset.cartCheck));
        else if (el.dataset.cartQty) showCartModal(Number(el.dataset.cartQty));
        else if (el.dataset.cartRemove) removeFromCart(Number(el.dataset.cartRemove));
    };

    // Finestra del carrello: quantità, unità e nota
    function showCartModal(itemId) {
        let found = findItem(itemId);
        let entry = cart.find(c => c.itemId === itemId);
        if (!found || !entry) return;
        let overlay = openModal(`
            <h3>✏️ <span class="product-name">${esc(found.item.text)}</span></h3>
            <div class="source-info">📌 ${esc(sourceOf(found.note).label)}</div>
            <div class="qty-label">Quantità:</div>
            <div class="qty-input-group">
                <button class="qty-dec" type="button" aria-label="Meno">−</button>
                <input type="number" inputmode="decimal" class="qty-input" value="${entry.quantity}" min="0" step="any" aria-label="Quantità">
                <button class="qty-inc" type="button" aria-label="Più">+</button>
                <select class="qty-unit" aria-label="Unità">${UNITS.map(u => `<option value="${esc(u[0])}" ${u[0] === entry.unit ? 'selected' : ''}>${esc(u[1])}</option>`).join('')}</select>
            </div>
            <div class="qty-hint">(0 per togliere dal carrello)</div>
            <label class="modal-field">Nota (facoltativa)
                <input type="text" class="m-note" value="${esc(found.item.note)}" placeholder="es. quello senza lattosio" maxlength="80">
            </label>
            <div class="modal-actions">
                <button class="btn-cancel" type="button">Annulla</button>
                <button class="btn-confirm" type="button">✅ Aggiorna</button>
                <button class="btn-delete" type="button">🗑️ Rimuovi</button>
            </div>`);
        let input = overlay.querySelector('.qty-input');
        let read = () => {
            let v = parseFloat(String(input.value).replace(',', '.'));
            return isNaN(v) ? entry.quantity : Math.max(0, Math.round(v * 100) / 100);
        };
        let confirmQty = () => {
            found.item.note = overlay.querySelector('.m-note').value.trim();
            setCart(itemId, read(), overlay.querySelector('.qty-unit').value);
            overlay.remove();
            commit();
        };
        overlay.querySelector('.qty-dec').onclick = () => { input.value = Math.max(0, Math.round((read() - 1) * 100) / 100); };
        overlay.querySelector('.qty-inc').onclick = () => { input.value = Math.round((read() + 1) * 100) / 100; };
        input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); confirmQty(); } };
        overlay.querySelector('.btn-confirm').onclick = confirmQty;
        overlay.querySelector('.btn-cancel').onclick = () => overlay.remove();
        overlay.querySelector('.btn-delete').onclick = () => { overlay.remove(); removeFromCart(itemId); };
    }

    // ---------- CONDIVISIONE DEL CARRELLO ----------
    function buildShareText() {
        let groups = cartGroups(true);
        if (!groups.length) return '';
        let lines = ['🛒 Lista della spesa'];
        for (let g of groups) {
            lines.push('', `📌 ${g.label}`);
            for (let { entry, text, note } of g.items) {
                let qty = (entry.unit || entry.quantity !== 1) ? ' ' + fmtQty(entry.quantity, entry.unit) : '';
                lines.push(`• ${text}${qty}${note ? ` (${note})` : ''}`);
            }
        }
        return lines.join('\n');
    }

    function copyText(text) {
        let fallback = () => {
            let ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
            document.body.removeChild(ta);
            showToast(ok ? '✅ Lista copiata' : '❌ Copia non riuscita: seleziona il testo a mano', ok ? 'success' : 'error');
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => showToast('✅ Lista copiata', 'success'), fallback);
        } else fallback();
    }

    function shareCart() {
        let text = buildShareText();
        if (!text) { showToast('Non c\'è niente da prendere nel carrello'); return; }
        let overlay = openModal(`
            <h3>📤 Condividi la lista</h3>
            <div class="source-info">Solo i prodotti ancora da prendere</div>
            <div class="share-preview">${esc(text)}</div>
            <div class="modal-actions">
                ${navigator.share ? '<button class="btn-confirm s-share" type="button">📤 Condividi…</button>' : ''}
                <a class="s-wa" href="https://wa.me/?text=${encodeURIComponent(text)}" target="_blank" rel="noopener">WhatsApp</a>
                <button class="btn-cancel s-copy" type="button">📋 Copia</button>
            </div>
            <div class="modal-actions"><button class="btn-cancel s-close" type="button">Chiudi</button></div>`);
        let shareBtn = overlay.querySelector('.s-share');
        if (shareBtn) shareBtn.onclick = () => {
            navigator.share({ text }).then(() => overlay.remove(), () => { /* annullato */ });
        };
        overlay.querySelector('.s-wa').onclick = () => setTimeout(() => overlay.remove(), 300);
        overlay.querySelector('.s-copy').onclick = () => { copyText(text); overlay.remove(); };
        overlay.querySelector('.s-close').onclick = () => overlay.remove();
    }

    // ---------- RENDER DELLA SPESA ----------
    function renderProducts(box, cartMap, q) {
        let items = box ? box.listItems : [];
        if (q) items = items.filter(it => norm(it.text).includes(q) || norm(it.note).includes(q));
        let html = '';
        if (!items.length) {
            html = '<div class="list-empty">Nessun prodotto</div>';
        } else {
            for (let it of items) {
                let entry = cartMap.get(it.id);
                let label = '🛒';
                if (entry) label = (entry.unit || entry.quantity !== 1) ? `✓ ${esc(fmtQty(entry.quantity, entry.unit))}` : '✓';
                html += `<div class="list-item ${entry ? 'in-cart' : ''}">
                            <button class="btn-cart-add ${entry ? 'in-cart' : ''}" type="button" data-cart-add="${it.id}" aria-label="${entry ? 'Modifica quantità' : 'Aggiungi al carrello'}">${label}</button>
                            <div class="list-main">
                                <input class="list-text ${entry ? 'in-cart-text' : ''}" value="${esc(it.text)}" data-text="${it.id}" aria-label="Nome del prodotto">
                                ${it.note ? `<div class="list-note">📝 ${esc(it.note)}</div>` : ''}
                            </div>
                            <button class="remove-item" type="button" data-menu="${it.id}" aria-label="Nota e sposta">⋯</button>
                            <button class="remove-item" type="button" data-remove="${it.id}" aria-label="Elimina prodotto">✖️</button>
                        </div>`;
            }
        }
        if (!q && box) {
            html += `<div class="add-item-row">
                        <input type="text" id="newInput-${box.id}" data-newitem="${box.id}" placeholder="Nuovo prodotto... (Invio)" enterkeyhint="done">
                        <button type="button" data-additem="${box.id}" aria-label="Aggiungi prodotto">➕</button>
                     </div>`;
        }
        return { html, count: items.length };
    }

    function render() {
        let board = document.getElementById('board');
        if (!board) return;
        let q = norm(searchQuery.trim());

        if (!categories.length) {
            board.innerHTML = `<div class="add-category-btn" id="addCatBtn">+ Crea prima categoria</div>`;
            renderCart();
            return;
        }

        let cartMap = new Map(cart.map(c => [c.itemId, c]));
        let html = '';
        let totalFound = 0;
        for (let cat of categories) {
            let isCatExpanded = q ? true : expandedCategories.has(cat.id);
            let hasSubs = cat.subCategories.length > 0;
            let body = '';
            let found = 0;

            if (hasSubs) {
                let subsHtml = '';
                for (let sub of cat.subCategories) {
                    let isSubExpanded = q ? true : expandedSubCategories.has(sub.id);
                    let res = renderProducts(getContainer(cat.id, sub.id), cartMap, q);
                    if (q && !res.count) continue;
                    found += res.count;
                    subsHtml += `<div class="subcategory-item">
                                <span class="subcategory-toggle" data-toggle-sub="${sub.id}">${isSubExpanded ? '▼' : '▶'}</span>
                                <input class="subcat-name" value="${esc(sub.name)}" data-cat="${cat.id}" data-sub="${sub.id}" aria-label="Nome del negozio">
                                <span class="sub-count">${res.count}</span>
                                <button class="icon-btn" type="button" data-delsub="${cat.id}|${sub.id}" style="min-width:32px;min-height:32px;" aria-label="Elimina negozio">✖️</button>
                            </div>
                            <div class="subcategory-body ${isSubExpanded ? '' : 'collapsed'}">
                                <div class="notes-container">${res.html}</div>
                            </div>`;
                }
                if (subsHtml) body += `<div class="subcategory-list">${subsHtml}</div>`;
            }

            let loose = getContainer(cat.id, null);
            if (loose) {
                let res = renderProducts(loose, cartMap, q);
                if (!q || res.count) {
                    found += res.count;
                    body += `${hasSubs ? '<div class="loose-label">📝 Senza negozio</div>' : ''}
                            <div class="notes-container">${res.html}</div>`;
                }
            }

            if (q && !found) continue;
            totalFound += found;
            html += `<div class="category-column">
                        <div class="category-header" data-toggle-cat="${cat.id}">
                            <span class="category-toggle ${isCatExpanded ? '' : 'collapsed'}">▼</span>
                            <input class="category-title" value="${esc(cat.name)}" data-cat="${cat.id}" aria-label="Nome della categoria">
                            <div class="category-actions">
                                <button class="icon-btn" type="button" data-addsub="${cat.id}" aria-label="Aggiungi negozio">➕</button>
                                <button class="icon-btn" type="button" data-delcat="${cat.id}" aria-label="Elimina categoria">🗑️</button>
                            </div>
                        </div>
                        <div class="category-body ${isCatExpanded ? '' : 'collapsed'}">${body}</div>
                    </div>`;
        }

        if (q) {
            if (!totalFound) html = `<div class="list-empty">🔍 Nessun prodotto trovato per "${esc(searchQuery.trim())}"</div>`;
        } else {
            html += `<div class="add-category-btn" id="addCatBtn">+ Aggiungi categoria</div>`;
        }
        board.innerHTML = html;
        renderCart();
    }

    // Un solo gestore per tutti i tocchi nell'elenco dei prodotti
    (function bindBoard() {
        let board = document.getElementById('board');
        board.onclick = (e) => {
            let el = e.target.closest('#addCatBtn,[data-toggle-sub],[data-addsub],[data-delcat],[data-delsub],[data-additem],[data-remove],[data-menu],[data-cart-add],[data-toggle-cat]');
            if (!el) return;
            let d = el.dataset;
            if (el.id === 'addCatBtn') addCategory();
            else if (d.toggleSub) { if (!searchQuery.trim()) toggleSubCategory(Number(d.toggleSub)); }
            else if (d.addsub) addSubCategory(Number(d.addsub));
            else if (d.delcat) deleteCategory(Number(d.delcat));
            else if (d.delsub) { let [c, s] = d.delsub.split('|'); deleteSubCategory(Number(c), Number(s)); }
            else if (d.additem) {
                let inp = document.getElementById(`newInput-${d.additem}`);
                if (inp && inp.value.trim()) addListItem(Number(d.additem), inp.value);
                else if (inp) inp.focus();
            }
            else if (d.remove) removeListItem(Number(d.remove));
            else if (d.menu) showProductModal(Number(d.menu));
            else if (d.cartAdd) quickAdd(Number(d.cartAdd));
            else if (d.toggleCat) {
                if (e.target.closest('input') || searchQuery.trim()) return;
                toggleCategory(Number(d.toggleCat));
            }
        };
        board.onchange = (e) => {
            let el = e.target;
            if (!el || !el.classList) return;
            if (el.classList.contains('category-title')) updateCategory(Number(el.dataset.cat), el.value);
            else if (el.classList.contains('subcat-name')) updateSubCategory(Number(el.dataset.cat), Number(el.dataset.sub), el.value);
            else if (el.classList.contains('list-text')) updateListItemText(Number(el.dataset.text), el.value);
        };
        board.onkeydown = (e) => {
            let el = e.target;
            if (e.key !== 'Enter' || !el || !el.dataset || !el.dataset.newitem) return;
            e.preventDefault();
            if (el.value.trim()) addListItem(Number(el.dataset.newitem), el.value);
        };
    })();

    // ---------- RICERCA ----------
    document.getElementById('searchInput').oninput = (e) => {
        searchQuery = e.target.value || '';
        document.getElementById('searchClear').style.display = searchQuery ? '' : 'none';
        render();
    };
    document.getElementById('searchClear').onclick = () => {
        let inp = document.getElementById('searchInput');
        inp.value = '';
        searchQuery = '';
        document.getElementById('searchClear').style.display = 'none';
        render();
        inp.focus();
    };

    // ---------- COSE DA FARE ----------
    const TODO_GROUPS = [
        { key: 'late', title: '⚠️ In ritardo' },
        { key: 'today', title: '📍 Oggi' },
        { key: 'next', title: '📅 Prossime' },
        { key: 'none', title: '📝 Senza data' },
        { key: 'done', title: '✅ Fatte' }
    ];

    function parseDay(s) {
        let [y, m, d] = s.split('-').map(Number);
        return new Date(y, m - 1, d);
    }

    function todayDate() {
        let d = new Date();
        return new Date(d.getFullYear(), d.getMonth(), d.getDate());
    }

    function isoDay(d) {
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    }

    // Momento della scadenza: con l'ora se c'è, altrimenti l'inizio del giorno
    function dueMoment(t) {
        if (!t.date) return null;
        let d = parseDay(t.date);
        if (t.time) { let [h, m] = t.time.split(':').map(Number); d.setHours(h, m, 0, 0); }
        return d;
    }

    function dateInfo(t) {
        if (!t.date) return { group: 'none', label: 'Aggiungi data' };
        let d = parseDay(t.date), today = todayDate();
        let diff = Math.round((d - today) / DAY);
        let opts = { weekday: 'short', day: 'numeric', month: 'short' };
        if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
        let nice = d.toLocaleDateString('it-IT', opts);
        if (diff < 0) return { group: 'late', label: diff === -1 ? 'Ieri' : nice };
        if (diff === 0) return { group: (t.time && dueMoment(t) < new Date()) ? 'late' : 'today', label: 'Oggi' };
        if (diff === 1) return { group: 'next', label: 'Domani' };
        return { group: 'next', label: nice };
    }

    // Link che apre Google Calendar con l'evento già compilato
    function gcalUrl(t) {
        let d = parseDay(t.date);
        let day = x => `${x.getFullYear()}${pad2(x.getMonth() + 1)}${pad2(x.getDate())}`;
        let dates;
        if (t.time) {
            let start = dueMoment(t), end = new Date(start.getTime() + 3600000);
            let stamp = x => `${day(x)}T${pad2(x.getHours())}${pad2(x.getMinutes())}00`;
            dates = stamp(start) + '/' + stamp(end);
        } else {
            dates = day(d) + '/' + day(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1));
        }
        return 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent(t.text) + '&dates=' + dates;
    }

    // File .ics con tutte le cose da fare aperte che hanno una data
    function buildIcs() {
        let list = todos.filter(t => !t.done && t.date);
        if (!list.length) return '';
        let day = x => `${x.getFullYear()}${pad2(x.getMonth() + 1)}${pad2(x.getDate())}`;
        let stamp = x => `${day(x)}T${pad2(x.getHours())}${pad2(x.getMinutes())}00`;
        let now = new Date();
        let utc = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}Z`;
        let escIcs = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
        let lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Attivita spesa e visite//Calendario//IT', 'CALSCALE:GREGORIAN'];
        for (let t of list) {
            let d = parseDay(t.date);
            lines.push('BEGIN:VEVENT', `UID:spesaflow-${t.id}@spesaflow`, `DTSTAMP:${utc}`, `SUMMARY:${escIcs(t.text)}`);
            if (t.time) {
                let start = dueMoment(t);
                lines.push(`DTSTART:${stamp(start)}`, `DTEND:${stamp(new Date(start.getTime() + 3600000))}`);
            } else {
                lines.push(`DTSTART;VALUE=DATE:${day(d)}`, `DTEND;VALUE=DATE:${day(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1))}`);
            }
            lines.push('END:VEVENT');
        }
        lines.push('END:VCALENDAR');
        return lines.join('\r\n') + '\r\n';
    }

    // Notifiche di Google Calendar: null = quelle predefinite, [] = nessuna, altrimenti minuti di anticipo (max 5)
    function normRem(rem) {
        if (!Array.isArray(rem)) return null;
        let list = rem.map(Number).filter(n => Number.isFinite(n) && n >= 0 && n <= 40320).map(n => Math.round(n));
        return [...new Set(list)].sort((a, b) => a - b).slice(0, 5);
    }

    function addTodo(text, date, time, rem, extra) {
        text = text.trim();
        if (!text) return false;
        if (time && !date) date = isoDay(new Date());   // solo l'ora: si intende oggi
        let id = uid();
        todos.push(Object.assign({ id, text, date: date || '', time: date ? (time || '') : '', done: false, gcal: false, gEventId: '', gSynced: '', gSkip: false, mod: Date.now(), rem: normRem(rem), place: '', visitId: 0 }, extra || {}));
        save();
        renderTodos();
        gcalSoon();
        return id;
    }

    function updateTodo(id, changes) {
        let t = todos.find(t => t.id === id);
        if (t) {
            if (['text', 'date', 'time', 'done', 'rem', 'place'].some(k => k in changes && JSON.stringify(changes[k]) !== JSON.stringify(t[k]))) t.mod = Date.now();
            Object.assign(t, changes);
            if (!t.date) t.time = '';
        }
        save();
        renderTodos();
        gcalSoon();
    }

    function removeTodo(id) {
        let t = todos.find(t => t.id === id);
        if (t && t.gEventId) gDeletes.push(t.gEventId);
        todos = todos.filter(t => t.id !== id);
        save();
        renderTodos();
        gcalSoon();
    }

    function clearDoneTodos() {
        let n = todos.filter(t => t.done).length;
        if (!n) return;
        if (!confirm(`🗑️ Eliminare le cose già fatte (${n})?`)) return;
        todos = todos.filter(t => !t.done);
        save();
        renderTodos();
    }

    function renderTodos() {
        renderTodoStatus();
        renderCalendar();
        renderVisits();   // la prossima visita di ogni persona è un'attività del calendario
    }

    // Contatore sulla scheda, avviso nella Spesa, pulsante di esportazione
    function renderTodoStatus() {
        let late = 0, today = 0;
        todos.forEach(t => {
            if (t.done) return;
            let g = dateInfo(t).group;
            if (g === 'late') late++;
            else if (g === 'today') today++;
        });
        let badge = document.getElementById('todoBadge');
        badge.textContent = late + today;
        badge.style.display = (late + today) ? '' : 'none';
        badge.classList.toggle('late', late > 0);

        let banner = document.getElementById('todoBanner');
        let parts = [];
        if (late) parts.push(`${late} in ritardo`);
        if (today) parts.push(`${today} per oggi`);
        banner.style.display = parts.length ? '' : 'none';
        banner.classList.toggle('late', late > 0);
        banner.textContent = parts.length ? `⏰ Cose da fare: ${parts.join(', ')} →` : '';

        document.getElementById('icsBtn').style.display = (!gLinked() && todos.some(t => !t.done && t.date)) ? '' : 'none';
        renderGcalBtn();
    }

    document.getElementById('todoBanner').onclick = () => {
        calSelected = isoDay(new Date());
        showMonthOf(calSelected);
        setTab('cal');
    };
    document.getElementById('icsBtn').onclick = () => {
        let ics = buildIcs();
        if (!ics) return;
        downloadFile(ics, 'text/calendar;charset=utf-8', 'attivita-calendario.ics');
        showToast('✅ File creato: importalo in Google Calendar', 'success');
    };

    // ---------- CALENDARIO ----------
    const WEEKDAYS = ['lun', 'mar', 'mer', 'gio', 'ven', 'sab', 'dom'];
    let calView = (() => { let d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; })();
    let calSelected = isoDay(new Date());

    function todoGroup(t) {
        return t.done ? 'done' : dateInfo(t).group;
    }

    function todosOn(iso) {
        let k = t => t.time || '99:99';
        return todos.filter(t => t.date === iso)
            .sort((a, b) => (a.done - b.done) || k(a).localeCompare(k(b)) || byText(a.text, b.text));
    }

    function showMonthOf(iso) {
        let d = parseDay(iso);
        calView = { y: d.getFullYear(), m: d.getMonth() };
    }

    function calRow(t, withDate) {
        let when = t.time ? esc(t.time) : '—';
        if (withDate) when = t.date ? esc(parseDay(t.date).toLocaleDateString('it-IT', { day: 'numeric', month: 'short' })) : '—';
        return `<div class="cal-item ${todoGroup(t)}">
                    <button class="todo-check" type="button" data-cal-check="${t.id}" aria-label="${t.done ? 'Segna come da fare' : 'Segna come fatta'}">${t.done ? '✓' : ''}</button>
                    <button type="button" class="cal-item-main" data-cal-edit="${t.id}" aria-label="Modifica">
                        <span class="cal-item-time">${when}</span>
                        <span class="cal-item-text">${esc(t.text)}${(t.gcal || t.gEventId) ? ' <span class="cal-sent" title="Su Google Calendar">📆</span>' : ''}</span>
                        <span class="cal-item-edit">✏️</span>
                    </button>
                </div>`;
    }

    function renderCalendar() {
        let box = document.getElementById('calBox');
        if (!box) return;
        let { y, m } = calView;
        let first = new Date(y, m, 1);
        let offset = (first.getDay() + 6) % 7;   // settimana da lunedì
        let days = new Date(y, m + 1, 0).getDate();
        let weeks = Math.ceil((offset + days) / 7);
        let today = isoDay(new Date());
        let prefix = `${y}-${pad2(m + 1)}-`;
        let monthCount = todos.filter(t => t.date && t.date.startsWith(prefix)).length;
        let title = first.toLocaleDateString('it-IT', { month: 'long', year: 'numeric' });

        let html = `<div class="cal-head">
                <button type="button" class="cal-nav" data-cal-nav="-1" aria-label="Mese precedente">‹</button>
                <div class="cal-title">${esc(title)}</div>
                <button type="button" class="cal-nav" data-cal-nav="1" aria-label="Mese successivo">›</button>
            </div>
            <div class="cal-tools">
                <button type="button" data-cal-today="1">Oggi</button>
                <span class="cal-count">${monthCount === 1 ? '1 attività' : monthCount + ' attività'} in questo mese</span>
            </div>
            <div class="cal-grid">${WEEKDAYS.map(w => `<div class="cal-wd">${w}</div>`).join('')}`;

        for (let i = 0; i < weeks * 7; i++) {
            let d = new Date(y, m, 1 - offset + i);
            let iso = isoDay(d);
            let list = todosOn(iso);
            let cls = ['cal-cell'];
            if (d.getMonth() !== m) cls.push('other');
            if (iso === today) cls.push('today');
            if (iso === calSelected) cls.push('selected');
            let chips = list.slice(0, 3).map(t =>
                `<button type="button" class="cal-ev ${todoGroup(t)}" data-cal-edit="${t.id}" title="${esc((t.time ? t.time + ' ' : '') + t.text)}">${t.time ? `<span class="cal-ev-time">${esc(t.time)} </span>` : ''}${esc(t.text)}</button>`
            ).join('');
            if (list.length > 3) chips += `<span class="cal-more">+${list.length - 3}</span>`;
            html += `<div class="${cls.join(' ')}" data-cal-day="${iso}" role="button" aria-label="${esc(d.toLocaleDateString('it-IT', { day: 'numeric', month: 'long' }))}"><span class="cal-num">${d.getDate()}</span>${chips}</div>`;
        }
        html += `</div>`;

        // Elenco del giorno selezionato
        let sel = parseDay(calSelected);
        let selList = todosOn(calSelected);
        html += `<div class="cal-day">
                <div class="cal-day-title">${esc(sel.toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' }))}</div>`;
        if (!selList.length) html += `<div class="cal-empty">Nessuna attività in questo giorno</div>`;
        for (let t of selList) html += calRow(t, false);
        html += `<div class="cal-add">
                    <input type="text" id="calNewText" placeholder="Nuova attività in questo giorno..." enterkeyhint="done" aria-label="Nuova attività">
                    <input type="time" id="calNewTime" aria-label="Ora (facoltativa)">
                    ${gLinked() ? `<button type="button" id="calRemBtn" class="${calNewRem !== null ? 'on' : ''}" aria-label="Notifiche su Google Calendar">🔔</button>` : ''}
                    <button type="button" id="calAddBtn" aria-label="Aggiungi">➕</button>
                </div>
                ${gLinked() ? `<div class="rem-box" id="calRemBox" style="${calRemOpen ? '' : 'display:none;'}"></div>` : ''}
            </div>`;

        // Attività rimaste indietro e attività senza data
        let k = t => (t.date || '') + (t.time || '99:99');
        let late = todos.filter(t => !t.done && t.date && dateInfo(t).group === 'late').sort((a, b) => k(a).localeCompare(k(b)));
        let undated = todos.filter(t => !t.done && !t.date).sort((a, b) => byText(a.text, b.text));
        if (late.length) html += `<div class="cal-day"><div class="cal-section late">⚠️ In ritardo (${late.length})</div>${late.map(t => calRow(t, true)).join('')}</div>`;
        if (undated.length) html += `<div class="cal-day"><div class="cal-section">📝 Senza data (${undated.length})</div>${undated.map(t => calRow(t, true)).join('')}<div class="cal-empty">Tocca un'attività per darle una data.</div></div>`;
        box.innerHTML = html;
        let remBox = document.getElementById('calRemBox');
        calRemCtl = remBox ? bindRemEditor(remBox, () => !!(document.getElementById('calNewTime') || {}).value, calNewRem, (st) => {
            calNewRem = st;
            let b = document.getElementById('calRemBtn');
            if (b) b.classList.toggle('on', st !== null);
        }) : null;
    }

    // ---------- NOTIFICHE DI GOOGLE CALENDAR ----------
    const REM_UNITS = [['minuti', 1], ['ore', 60], ['giorni', 1440], ['settimane', 10080]];

    function remRowTimed(m, i) {
        let f = 1;
        for (let [, size] of REM_UNITS) if (m >= size && m % size === 0) f = size;
        return `<div class="rem-row">
                <input type="number" class="rem-n" min="0" max="${40320 / f}" value="${m / f}" inputmode="numeric" aria-label="Quanto prima">
                <select class="rem-u" aria-label="Unità">${REM_UNITS.map(([u, size]) => `<option value="${size}" ${size === f ? 'selected' : ''}>${u}</option>`).join('')}</select>
                <span>prima</span>
                <button type="button" class="rem-del" data-rem-del="${i}" aria-label="Togli notifica">✖</button>
            </div>`;
    }

    // Attività senza orario: l'evento inizia a mezzanotte, quindi "N giorni prima alle HH:MM"
    function remRowAllDay(m, i) {
        let days = Math.ceil(m / 1440);
        let mins = days * 1440 - m;
        return `<div class="rem-row">
                <input type="number" class="rem-d" min="0" max="28" value="${days}" inputmode="numeric" aria-label="Giorni prima">
                <span>giorni prima alle</span>
                <input type="time" class="rem-t" value="${pad2(Math.floor(mins / 60))}:${pad2(mins % 60)}" aria-label="Ora">
                <button type="button" class="rem-del" data-rem-del="${i}" aria-label="Togli notifica">✖</button>
            </div>`;
    }

    function remEditorHtml(rem, timed) {
        let mode = rem === null ? 'default' : (rem.length ? 'custom' : 'none');
        let html = `<div class="rem-title">🔔 Notifiche su Google Calendar</div>
            <select class="rem-mode" aria-label="Tipo di notifiche">
                <option value="default" ${mode === 'default' ? 'selected' : ''}>Quelle predefinite di Google</option>
                <option value="custom" ${mode === 'custom' ? 'selected' : ''}>Scelgo io</option>
                <option value="none" ${mode === 'none' ? 'selected' : ''}>Nessuna notifica</option>
            </select>`;
        if (mode === 'custom') {
            html += rem.map((m, i) => timed ? remRowTimed(m, i) : remRowAllDay(m, i)).join('');
            if (rem.length < 5) html += `<button type="button" class="rem-add" data-rem-add="1">+ Aggiungi notifica</button>`;
            if (!timed) html += `<div class="rem-hint">Senza orario l'evento dura tutto il giorno: le notifiche possono arrivare al più tardi a mezzanotte del giorno stesso (0 giorni prima alle 00:00).</div>`;
        }
        return html;
    }

    // Legge le righe nell'ordine in cui sono mostrate
    function readRemRows(box, timed) {
        return [...box.querySelectorAll('.rem-row')].map(row => {
            if (timed) {
                let n = parseFloat(row.querySelector('.rem-n').value);
                let f = Number(row.querySelector('.rem-u').value) || 1;
                return isNaN(n) ? null : Math.round(n * f);
            }
            let d = parseInt(row.querySelector('.rem-d').value);
            let [h, mi] = (row.querySelector('.rem-t').value || '09:00').split(':').map(Number);
            if (isNaN(d)) return null;
            return Math.max(0, d * 1440 - (h * 60 + mi));
        }).filter(n => n !== null);
    }

    function bindRemEditor(box, isTimed, initial, onChange) {
        let state = normRem(initial);
        let read = () => {
            let modeEl = box.querySelector('.rem-mode');
            let mode = modeEl ? modeEl.value : 'default';
            if (mode === 'default') return null;
            if (mode === 'none') return [];
            return normRem(readRemRows(box, isTimed()));
        };
        let draw = () => { box.innerHTML = remEditorHtml(state, isTimed()); };
        let update = (s) => { state = normRem(s); if (onChange) onChange(state); };
        box.onchange = (e) => {
            if (e.target.classList.contains('rem-mode')) {
                let mode = e.target.value;
                update(mode === 'default' ? null : mode === 'none' ? [] : (state && state.length ? state : [isTimed() ? 30 : 900]));
                draw();
            } else {
                update(read());
            }
        };
        box.onclick = (e) => {
            let add = e.target.closest('[data-rem-add]');
            let del = e.target.closest('[data-rem-del]');
            if (!add && !del) return;
            let rows = readRemRows(box, isTimed());
            if (add) {
                let options = isTimed() ? [10, 30, 60, 120, 1440, 2880, 10080] : [900, 2340, 3780, 9540];
                // la nuova notifica va in fondo: un anticipo più lungo di quelli già scelti
                let longest = rows.length ? Math.max(...rows) : -1;
                rows.push(options.find(o => o > longest) || options.find(o => !rows.includes(o)) || 0);
            } else {
                rows.splice(Number(del.dataset.remDel), 1);
            }
            update(rows);
            draw();
        };
        draw();
        return { get: () => read(), redraw: () => { state = read(); draw(); } };
    }

    let calNewRem = null, calRemOpen = false, calRemCtl = null;

    function addFromCalendar() {
        let text = document.getElementById('calNewText');
        let time = document.getElementById('calNewTime');
        if (!text.value.trim()) { text.focus(); return; }
        let rem = gLinked() ? calNewRem : null;
        calNewRem = null;
        calRemOpen = false;
        addTodo(text.value, calSelected, time.value || '', rem);
        let again = document.getElementById('calNewText');
        if (again) again.focus();   // per inserirne più di fila
    }

    // Finestra di modifica di un'attività (dal calendario)
    function showTodoModal(id) {
        let t = todos.find(t => t.id === id);
        if (!t) return;
        let googleDay = t.date ? `https://calendar.google.com/calendar/r/day/${t.date.replace(/-0?/g, '/')}` : 'https://calendar.google.com/';
        let overlay = openModal(`
            <h3>✏️ Modifica attività</h3>
            <label class="modal-field">Testo
                <input type="text" class="m-text" value="${esc(t.text)}">
            </label>
            <div class="modal-row">
                <label class="modal-field">Data
                    <input type="date" class="m-date" value="${esc(t.date)}">
                </label>
                <label class="modal-field">Ora
                    <input type="time" class="m-time" value="${esc(t.time)}">
                </label>
            </div>
            <label class="modal-check"><input type="checkbox" class="m-done" ${t.done ? 'checked' : ''}> Fatta</label>
            ${gLinked() ? '<div class="rem-box m-rem"></div>' : ''}
            ${gcalModalHtml(t, googleDay)}
            ${visitLinkHtml(t)}
            <div class="sync-error" role="alert"></div>
            <div class="modal-actions">
                <button class="btn-delete m-del" type="button">🗑️ Elimina</button>
                <button class="btn-cancel m-cancel" type="button">Annulla</button>
                <button class="btn-confirm m-save" type="button">✅ Salva</button>
            </div>`);
        let q = sel => overlay.querySelector(sel);
        q('.m-cancel').onclick = () => overlay.remove();
        q('.m-del').onclick = () => {
            if (!confirm(`🗑️ Eliminare "${t.text}"?`)) return;
            let wasSent = t.gcal;
            overlay.remove();
            removeTodo(t.id);
            if (wasSent) showToast('📆 Ricorda di eliminare l\'evento anche da Google Calendar (era una copia non collegata)');
        };
        q('.m-save').onclick = () => {
            let text = q('.m-text').value.trim();
            if (!text) { q('.sync-error').textContent = 'Il testo non può essere vuoto'; return; }
            let date = q('.m-date').value || '';
            let time = q('.m-time').value || '';
            if (time && !date) date = isoDay(new Date());   // solo l'ora: si intende oggi
            if (!date) time = '';
            let changed = text !== t.text || date !== t.date || time !== t.time;
            let wasSent = t.gcal;
            overlay.remove();
            if (date) { calSelected = date; showMonthOf(date); }
            updateTodo(t.id, { text, date, time, done: q('.m-done').checked, gcal: (changed && !gLinked()) ? false : t.gcal, rem: remCtl ? remCtl.get() : t.rem });
            if (changed && wasSent) showToast('📆 Ricorda di aggiornare l\'evento anche su Google Calendar');
        };
        // Invio a Google Calendar: salva anche le modifiche fatte nella finestra
        let gl = q('.m-gcal');
        if (gl) gl.onclick = (e) => {
            let text = q('.m-text').value.trim();
            let date = q('.m-date').value || '';
            let time = date ? (q('.m-time').value || '') : '';
            if (!text || !date) {
                e.preventDefault();
                q('.sync-error').textContent = !text ? 'Il testo non può essere vuoto' : 'Scegli prima una data';
                return;
            }
            gl.href = gcalUrl({ text, date, time });
            setTimeout(() => {
                overlay.remove();
                calSelected = date;
                showMonthOf(date);
                updateTodo(t.id, { text, date, time, done: q('.m-done').checked, gcal: true });
            }, 0);
        };
        let remCtl = q('.m-rem') ? bindRemEditor(q('.m-rem'), () => !!q('.m-time').value, t.rem) : null;
        if (remCtl) q('.m-time').onchange = () => remCtl.redraw();
        let personBtn = q('.m-person');
        if (personBtn) personBtn.onclick = () => { overlay.remove(); showPersonModal(t.visitId); };
        let link = q('.m-link');
        if (link) link.onclick = (e) => {
            e.preventDefault();
            overlay.remove();
            updateTodo(t.id, { gcal: false, gSkip: false });
            showToast('🔗 Verrà collegata a Google Calendar', 'success');
        };
        let ti = q('.m-text');
        ti.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); q('.m-save').click(); } };
    }

    document.getElementById('calBox').onclick = (e) => {
        if (e.target.closest('.rem-box')) return;   // gestito dall'editor delle notifiche
        if (e.target.closest('#calRemBtn')) {
            calRemOpen = !calRemOpen;
            let rb = document.getElementById('calRemBox');
            if (rb) rb.style.display = calRemOpen ? '' : 'none';
            return;
        }
        let el = e.target.closest('[data-cal-edit],[data-cal-check],[data-cal-nav],[data-cal-today],#calAddBtn,[data-cal-day]');
        if (!el) return;
        let d = el.dataset;
        if (d.calEdit) {
            let t = todos.find(t => t.id === Number(d.calEdit));
            if (t && t.date) calSelected = t.date;
            showTodoModal(Number(d.calEdit));
            renderCalendar();
        } else if (d.calCheck) {
            let t = todos.find(t => t.id === Number(d.calCheck));
            if (t) updateTodo(t.id, { done: !t.done });
        } else if (d.calNav) {
            let n = new Date(calView.y, calView.m + Number(d.calNav), 1);
            calView = { y: n.getFullYear(), m: n.getMonth() };
            renderCalendar();
        } else if (d.calToday) {
            calSelected = isoDay(new Date());
            showMonthOf(calSelected);
            renderCalendar();
        } else if (el.id === 'calAddBtn') {
            addFromCalendar();
        } else if (d.calDay) {
            calSelected = d.calDay;
            showMonthOf(calSelected);
            renderCalendar();
        }
    };
    document.getElementById('calBox').onchange = (e) => {
        if (e.target && e.target.id === 'calNewTime' && calRemCtl) calRemCtl.redraw();
    };
    document.getElementById('calBox').onkeydown = (e) => {
        if (e.key === 'Enter' && e.target && e.target.id === 'calNewText') { e.preventDefault(); addFromCalendar(); }
    };

    // ---------- AVVISI ALLA SCADENZA (solo mentre l'app è aperta) ----------
    let lastDayChecked = isoDay(new Date());

    function canNotify() {
        return typeof Notification !== 'undefined';
    }

    function renderNotifyBtn() {
        document.getElementById('notifyBtn').style.display = (canNotify() && Notification.permission === 'default') ? '' : 'none';
    }

    document.getElementById('notifyBtn').onclick = () => {
        let done = () => {
            renderNotifyBtn();
            if (Notification.permission === 'granted') showToast('🔔 Avvisi attivi: arrivano solo mentre l\'app è aperta', 'success');
            else if (Notification.permission === 'denied') showToast('Avvisi bloccati dal browser: vedrai solo quelli dentro l\'app');
        };
        try {
            let r = Notification.requestPermission(done);
            if (r && r.then) r.then(done, done);
        } catch (e) {
            document.getElementById('notifyBtn').style.display = 'none';
        }
    };

    function checkDue() {
        let now = new Date();
        let due = [];
        // gli avvisi già mostrati si ricordano solo su questo dispositivo
        let seen = {};
        try { seen = JSON.parse(lsGet('spesaflow_notified') || '{}') || {}; } catch (e) { seen = {}; }
        todos.forEach(t => {
            if (t.done || !t.date || !t.time) return;
            let key = t.date + 'T' + t.time;
            if (seen[t.id] === key || dueMoment(t) > now) return;
            seen[t.id] = key;
            due.push(t);
        });
        let today = isoDay(now);
        let dayChanged = today !== lastDayChecked;
        lastDayChecked = today;
        if (due.length) {
            Object.keys(seen).forEach(id => { if (!todos.some(t => String(t.id) === id)) delete seen[id]; });
            lsSet('spesaflow_notified', JSON.stringify(seen));
            let msg = due.length === 1 ? `${due[0].text} (${due[0].time})` : `${due.length} cose da fare in scadenza`;
            showToast('⏰ ' + msg);
            if (canNotify() && Notification.permission === 'granted') {
                try { new Notification('⏰ Cose da fare', { body: msg }); } catch (e) { /* su alcuni telefoni non è permesso: resta l'avviso nell'app */ }
            }
        }
        if (due.length || dayChanged) renderTodos();
    }

    // ---------- SINCRONIZZAZIONE TRA DISPOSITIVI (archivio "Gist" su GitHub, cifrato) ----------
    // I dati partono dal telefono già cifrati (AES-GCM a 256 bit). La chiave nasce dalla parola d'ordine
    // (PBKDF2-SHA256) e resta solo sui dispositivi: su GitHub c'è solo testo illeggibile.
    const KDF_ITER = 600000;
    let syncKey = null;            // chiave di cifratura (CryptoKey)
    let syncKeyInfo = null;        // { salt, iter } con cui è stata ricavata
    let lockMode = '';             // 'enter' = serve la parola d'ordine, 'setup' = va scelta
    let lockShown = false;

    function syncOn() {
        return !!(sync.token && sync.gistId);
    }

    function loadSync() {
        try {
            let s = JSON.parse(lsGet('spesaflow_sync') || '{}') || {};
            sync = { token: s.token || '', gistId: s.gistId || '', base: Number(s.base) || 0, dirty: !!s.dirty, lastOk: Number(s.lastOk) || 0, needsMigration: !!s.needsMigration, rekey: !!s.rekey };
        } catch (e) { /* resta scollegata */ }
    }

    function saveSync() {
        lsSet('spesaflow_sync', JSON.stringify(sync));
    }

    function fmtMoment(ts) {
        return new Date(ts).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    }

    function syncStatusText() {
        if (syncState === 'busy') return '⏳ Sincronizzazione in corso…';
        if (syncState === 'error') return '⚠️ ' + syncError;
        if (syncState === 'locked') return '🔒 In pausa: ' + (syncError || 'serve la parola d\'ordine dei dati');
        if (syncState === 'ok') return '✅ Sincronizzata e cifrata' + (sync.lastOk ? ` (ultimo controllo: ${fmtMoment(sync.lastOk)})` : '');
        return 'Non attiva';
    }

    function setSyncState(state, msg) {
        syncState = state;
        syncError = msg || '';
        let btn = document.getElementById('syncBtn');
        btn.textContent = ({ off: '☁️', busy: '⏳', ok: '✅', error: '⚠️', locked: '🔒' }[state] || '☁️') + ' Sync';
        let line = document.getElementById('syncStatusLine');
        if (line) line.textContent = syncStatusText();
    }

    function syncErrorText(e) {
        if (e && (e.status === 401 || e.status === 403)) return 'La chiave di GitHub non è valida o è scaduta';
        if (e && e.status === 404) return 'Archivio online non trovato';
        if (e && e.code === 'crypto') return 'Questo browser non permette la cifratura: aggiornalo o usa Chrome';
        return 'Nessuna connessione: riprovo appena possibile';
    }

    async function gh(path, opts) {
        opts = opts || {};
        let headers = { 'Accept': 'application/vnd.github+json', 'Authorization': 'Bearer ' + sync.token };
        if (opts.body) headers['Content-Type'] = 'application/json';
        let r = await fetch('https://api.github.com' + path, { method: opts.method || 'GET', body: opts.body, headers, cache: 'no-store' });
        if (!r.ok) { let e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
        return r.status === 204 ? null : r.json();
    }

    // --- cifratura ---
    function toB64(buf) {
        let a = new Uint8Array(buf), s = '';
        for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
        return btoa(s);
    }

    function fromB64(str) {
        let s = atob(str), a = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
        return a;
    }

    function cryptoOk() {
        return !!(window.crypto && crypto.subtle && crypto.getRandomValues);
    }

    async function deriveKey(pass, saltB64, iter) {
        if (!cryptoOk()) { let e = new Error('crypto'); e.code = 'crypto'; throw e; }
        let base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: fromB64(saltB64), iterations: iter, hash: 'SHA-256' },
            base, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    }

    async function storeKey(key, info) {
        syncKey = key;
        syncKeyInfo = info;
        let raw = await crypto.subtle.exportKey('raw', key);
        lsSet('spesaflow_synckey', JSON.stringify({ salt: info.salt, iter: info.iter, key: toB64(raw) }));
    }

    async function loadKey() {
        syncKey = null;
        syncKeyInfo = null;
        try {
            let k = JSON.parse(lsGet('spesaflow_synckey') || 'null');
            if (!k || !k.key || !cryptoOk()) return;
            syncKey = await crypto.subtle.importKey('raw', fromB64(k.key), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
            syncKeyInfo = { salt: k.salt, iter: Number(k.iter) || KDF_ITER };
        } catch (e) { syncKey = null; syncKeyInfo = null; }
    }

    function forgetKey() {
        syncKey = null;
        syncKeyInfo = null;
        lsSet('spesaflow_synckey', '');
    }

    function newSalt() {
        return toB64(crypto.getRandomValues(new Uint8Array(16)));
    }

    function isEnvelope(d) {
        return !!(d && d.spesaflowEncrypted === 1 && d.salt && d.iv && d.data);
    }

    async function encryptPayload() {
        let iv = crypto.getRandomValues(new Uint8Array(12));
        let ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, syncKey, new TextEncoder().encode(payload()));
        return JSON.stringify({ spesaflowEncrypted: 1, v: 1, kdf: 'PBKDF2-SHA256', iter: syncKeyInfo.iter, salt: syncKeyInfo.salt, iv: toB64(iv), data: toB64(ct) });
    }

    // Prova a decifrare con una chiave; null se la chiave è sbagliata
    async function tryDecrypt(env, key) {
        try {
            let pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv) }, key, fromB64(env.data));
            let d = JSON.parse(new TextDecoder().decode(pt));
            return (d && Array.isArray(d.categories) && Array.isArray(d.notes)) ? d : null;
        } catch (e) { return null; }
    }

    // --- archivio online ---
    // { kind: 'none' } | { kind: 'plain', data } (vecchio archivio in chiaro) | { kind: 'enc', env }
    async function readRemoteRaw() {
        let g = await gh('/gists/' + sync.gistId);
        let f = g && g.files && g.files[SYNC_FILE];
        if (!f) return { kind: 'none' };
        let text = f.content;
        if (f.truncated && f.raw_url) text = await (await fetch(f.raw_url, { cache: 'no-store' })).text();
        let d = null;
        try { d = JSON.parse(text); } catch (e) { d = null; }
        if (isEnvelope(d)) return { kind: 'enc', env: d };
        if (d && Array.isArray(d.categories) && Array.isArray(d.notes)) return { kind: 'plain', data: d };
        return { kind: 'none' };
    }

    async function findArchive() {
        let list = await gh('/gists?per_page=100');
        return Array.isArray(list) ? list.find(g => g.files && g.files[SYNC_FILE]) : null;
    }

    async function createArchive() {
        let g = await gh('/gists', { method: 'POST', body: JSON.stringify({ description: 'Attività, spesa e visite - dati cifrati', public: false, files: { [SYNC_FILE]: { content: await encryptPayload() } } }) });
        return g.id;
    }

    // Invia i dati cifrati. Se l'archivio conteneva dati in chiaro (o è cambiata la parola d'ordine)
    // ne crea uno nuovo ed elimina il vecchio: così su GitHub non resta nessuna versione leggibile.
    async function pushRemote() {
        let at = dataUpdatedAt;
        if (sync.needsMigration || !sync.gistId) {
            let oldId = sync.gistId;
            sync.gistId = await createArchive();
            sync.needsMigration = false;
            saveSync();
            if (oldId && oldId !== sync.gistId) {
                try { await gh('/gists/' + oldId, { method: 'DELETE' }); }
                catch (e) { if (e.status !== 404) showToast('⚠️ Non sono riuscito a eliminare il vecchio archivio su GitHub: eliminalo da gist.github.com', 'error'); }
            }
        } else {
            await gh('/gists/' + sync.gistId, { method: 'PATCH', body: JSON.stringify({ files: { [SYNC_FILE]: { content: await encryptPayload() } } }) });
        }
        sync.base = at;
        sync.dirty = dataUpdatedAt !== at;   // modifiche fatte durante l'invio: partono al prossimo giro
    }

    // Sostituisce i dati di questo dispositivo con quelli online
    function applyRemote(r) {
        categories = r.categories;
        notes = r.notes;
        cart = r.cart;
        todos = r.todos;
        if (Array.isArray(r.gDeletes)) gDeletes = r.gDeletes;
        if (Array.isArray(r.visits)) visits = r.visits;
        normalizeData();
        dataUpdatedAt = Number(r.updatedAt) || Date.now();
        sync.base = dataUpdatedAt;
        sync.dirty = false;
        writeLocal();
        loadUiState();
        render();
        renderTodos();
        gcalSoon();   // porta su Google le modifiche arrivate dagli altri dispositivi
    }

    function lockSync(mode, msg) {
        lockMode = mode;
        setSyncState('locked', msg);
        if (!lockShown && !document.querySelector('.qty-modal-overlay')) {
            lockShown = true;
            setTimeout(() => showUnlockModal(), 400);
        }
    }

    // Regola: se entrambe le parti sono cambiate, vince la modifica più recente
    async function syncNow(retried) {
        if (!syncOn()) return;
        if (syncing) { syncAgain = true; return; }
        syncing = true;
        clearTimeout(pushTimer);
        setSyncState('busy');
        try {
          if (sync.rekey && syncKey) {
            // parola d'ordine nuova: l'archivio si ricrea con i dati di questo dispositivo
            sync.needsMigration = true;
            await pushRemote();
            sync.rekey = false;
          } else {
            let raw = await readRemoteRaw();
            let r = null;
            if (raw.kind === 'enc') {
                r = (syncKey && syncKeyInfo && raw.env.salt === syncKeyInfo.salt) ? await tryDecrypt(raw.env, syncKey) : null;
                if (!r) {
                    syncing = false;
                    lockSync('enter', syncKey ? 'la parola d\'ordine è stata cambiata su un altro dispositivo' : 'inserisci la parola d\'ordine dei dati');
                    return;
                }
            } else if (raw.kind === 'plain') {
                if (!syncKey) {
                    syncing = false;
                    lockSync('setup', 'scegli una parola d\'ordine per cifrare i dati');
                    return;
                }
                r = raw.data;
                sync.needsMigration = true;   // archivio ancora in chiaro: va sostituito
            } else if (!syncKey) {
                syncing = false;
                lockSync('setup', 'scegli una parola d\'ordine per cifrare i dati');
                return;
            }

            if (!r) await pushRemote();
            else if (sync.dirty) {
                if ((Number(r.updatedAt) || 0) > dataUpdatedAt) applyRemote(r);
                else await pushRemote();
            }
            else if ((Number(r.updatedAt) || 0) !== sync.base) applyRemote(r);
            if (sync.needsMigration) await pushRemote();
          }
            sync.lastOk = Date.now();
            saveSync();
            setSyncState('ok');
            renderBackupBanner();
        } catch (e) {
            if (e && e.status === 404 && !retried) {
                // l'archivio è stato sostituito da un altro dispositivo: lo cerco
                try {
                    let found = await findArchive();
                    if (found && found.id !== sync.gistId) {
                        sync.gistId = found.id;
                        sync.needsMigration = false;
                        saveSync();
                        syncing = false;
                        return syncNow(true);
                    }
                } catch (e2) { /* sotto mostro l'errore */ }
            }
            setSyncState('error', syncErrorText(e));
        }
        syncing = false;
        if (syncAgain || sync.dirty) { syncAgain = false; clearTimeout(pushTimer); pushTimer = setTimeout(syncNow, 1500); }
    }

    function disconnectSync() {
        clearTimeout(pushTimer);
        sync = { token: '', gistId: '', base: 0, dirty: false, lastOk: 0, needsMigration: false };
        saveSync();
        forgetKey();
        lockMode = '';
        setSyncState('off');
    }

    // Campi per la parola d'ordine: 'enter' una sola, 'setup' con conferma
    function passFieldsHtml(mode) {
        return `<label class="modal-field">${mode === 'setup' ? 'Nuova parola d\'ordine (almeno 8 caratteri)' : 'Parola d\'ordine dei dati'}
                <input type="password" class="k-pass" autocomplete="${mode === 'setup' ? 'new-password' : 'current-password'}" autocapitalize="off" spellcheck="false">
            </label>
            ${mode === 'setup' ? `<label class="modal-field">Ripetila
                <input type="password" class="k-pass2" autocomplete="new-password" autocapitalize="off" spellcheck="false">
            </label>` : ''}
            <label class="modal-check"><input type="checkbox" class="k-show"> Mostra</label>`;
    }

    function bindPassFields(overlay) {
        let show = overlay.querySelector('.k-show');
        if (show) show.onchange = () => overlay.querySelectorAll('.k-pass, .k-pass2').forEach(i => { i.type = show.checked ? 'text' : 'password'; });
    }

    // Legge e controlla la parola d'ordine; restituisce null (e mostra l'errore) se non va bene
    function readPass(overlay, mode) {
        let err = overlay.querySelector('.sync-error');
        let p1 = overlay.querySelector('.k-pass').value;
        if (mode === 'setup') {
            let p2 = overlay.querySelector('.k-pass2').value;
            if (p1.length < 8) { err.textContent = 'Usa almeno 8 caratteri: meglio una frase che ricordi facilmente'; return null; }
            if (p1 !== p2) { err.textContent = 'Le due parole d\'ordine non coincidono'; return null; }
        } else if (!p1) { err.textContent = 'Scrivi la parola d\'ordine'; return null; }
        return p1;
    }

    const PASS_WARNING = `<div class="gcal-note">🔐 Usa la stessa parola d'ordine su tutti i tuoi dispositivi. Non viene inviata a nessuno: <b>se la dimentichi i dati online non si possono recuperare</b> (restano però sui tuoi dispositivi). Scrivila in un posto sicuro.</div>`;

    // Sblocco o impostazione della parola d'ordine per un collegamento già attivo
    function showUnlockModal() {
        if (!syncOn()) return;
        let mode = lockMode === 'setup' ? 'setup' : 'enter';
        let overlay = openModal(`
            <h3>${mode === 'setup' ? '🔐 Proteggi la sincronizzazione' : '🔒 Parola d\'ordine dei dati'}</h3>
            <div class="sync-text">${mode === 'setup'
                ? 'D\'ora in poi i dati vengono cifrati prima di partire dal telefono, così su GitHub nessuno può leggerli. Scegli una parola d\'ordine: andrà inserita una volta su ogni dispositivo.'
                : 'I dati online sono cifrati. Inserisci la parola d\'ordine che hai scelto per sbloccare la sincronizzazione su questo dispositivo.'}</div>
            ${passFieldsHtml(mode)}
            ${mode === 'setup' ? PASS_WARNING : ''}
            <div class="sync-error" role="alert"></div>
            <div class="modal-actions">
                <button class="btn-cancel k-later" type="button">Più tardi</button>
                <button class="btn-confirm k-ok" type="button">${mode === 'setup' ? '🔐 Cifra e sincronizza' : '🔓 Sblocca'}</button>
            </div>
            ${mode === 'enter' ? '<div class="sync-text"><a href="#" class="k-forgot">Non ricordo la parola d\'ordine</a></div>' : ''}`);
        bindPassFields(overlay);
        let ok = overlay.querySelector('.k-ok');
        let err = overlay.querySelector('.sync-error');
        overlay.querySelector('.k-later').onclick = () => overlay.remove();
        let forgot = overlay.querySelector('.k-forgot');
        if (forgot) forgot.onclick = (e) => {
            e.preventDefault();
            if (!confirm('Ricreare l\'archivio online con i dati di QUESTO dispositivo e una nuova parola d\'ordine?\nI dati online attuali verranno eliminati; gli altri dispositivi dovranno inserire la nuova parola d\'ordine.')) return;
            overlay.remove();
            lockMode = 'setup';
            sync.needsMigration = true;   // nuovo archivio, il vecchio viene eliminato
            sync.rekey = true;
            sync.dirty = true;
            saveSync();
            showUnlockModal();
        };
        ok.onclick = async () => {
            let pass = readPass(overlay, mode);
            if (pass === null) return;
            ok.disabled = true;
            ok.textContent = 'Attendi…';
            err.textContent = '';
            try {
                if (mode === 'setup') {
                    let info = { salt: newSalt(), iter: KDF_ITER };
                    await storeKey(await deriveKey(pass, info.salt, info.iter), info);
                } else {
                    let raw = await readRemoteRaw();
                    if (raw.kind !== 'enc') { lockMode = 'setup'; overlay.remove(); showUnlockModal(); return; }
                    let info = { salt: raw.env.salt, iter: Number(raw.env.iter) || KDF_ITER };
                    let key = await deriveKey(pass, info.salt, info.iter);
                    if (!(await tryDecrypt(raw.env, key))) {
                        err.textContent = 'Parola d\'ordine sbagliata';
                        ok.disabled = false;
                        ok.textContent = '🔓 Sblocca';
                        return;
                    }
                    await storeKey(key, info);
                }
                lockMode = '';
                overlay.remove();
                await syncNow();
                if (syncState === 'ok') showToast(mode === 'setup' ? '🔐 Dati cifrati e sincronizzati' : '🔓 Sincronizzazione sbloccata', 'success');
            } catch (e) {
                err.textContent = syncErrorText(e);
                ok.disabled = false;
                ok.textContent = mode === 'setup' ? '🔐 Cifra e sincronizza' : '🔓 Sblocca';
            }
        };
        overlay.querySelector('.k-pass').focus();
    }

    // Dopo il primo collegamento, se online ci sono già dati: quali tenere?
    function showSyncChoice(remote) {
        let overlay = openModal(`
            <h3>☁️ Dati già presenti online</h3>
            <div class="sync-text">Nel tuo account ci sono già dati dell'app${remote.updatedAt ? ` (ultima modifica: ${esc(fmtMoment(remote.updatedAt))})` : ''}. Quali vuoi tenere?</div>
            <div class="modal-actions"><button class="btn-confirm c-remote" type="button">⬇️ Usa i dati online</button></div>
            <div class="sync-text">I dati di questo dispositivo vengono sostituiti.</div>
            <div class="modal-actions"><button class="btn-delete c-local" type="button">⬆️ Usa i dati di questo dispositivo</button></div>
            <div class="sync-text">I dati online (e degli altri dispositivi) vengono sostituiti.</div>
            <div class="modal-actions"><button class="btn-cancel c-cancel" type="button">Annulla</button></div>`);
        overlay.onclick = null;   // qui bisogna scegliere
        let finish = async (useLocal) => {
            try {
                if (useLocal) { dataUpdatedAt = Date.now(); writeLocal(); }
                else applyRemote(remote);
                if (useLocal || sync.needsMigration) await pushRemote();
                sync.lastOk = Date.now();
                saveSync();
                setSyncState('ok');
                overlay.remove();
                showToast(useLocal ? '✅ Dati di questo dispositivo caricati online' : '✅ Dati online caricati', 'success');
            } catch (e) {
                disconnectSync();
                overlay.remove();
                showToast('❌ ' + syncErrorText(e), 'error');
            }
        };
        overlay.querySelector('.c-remote').onclick = () => finish(false);
        overlay.querySelector('.c-local').onclick = () => finish(true);
        overlay.querySelector('.c-cancel').onclick = () => { disconnectSync(); overlay.remove(); };
    }

    function showSyncModal() {
        if (syncOn()) {
            if (syncState === 'locked') { showUnlockModal(); return; }
            let overlay = openModal(`
                <h3>☁️ Sincronizzazione</h3>
                <div class="sync-status" id="syncStatusLine">${esc(syncStatusText())}</div>
                <div class="sync-text">Le modifiche vengono cifrate e inviate da sole dopo un paio di secondi, e scaricate quando apri l'app. Per collegare un altro dispositivo, apri lì l'app e inserisci la stessa chiave di GitHub e la stessa parola d'ordine.</div>
                <div class="modal-actions">
                    <button class="btn-confirm s-now" type="button">🔄 Sincronizza ora</button>
                    <button class="btn-cancel s-pass" type="button">🔑 Cambia parola d'ordine</button>
                </div>
                <div class="modal-actions">
                    <button class="btn-delete s-off" type="button">Scollega</button>
                    <button class="btn-cancel s-close" type="button">Chiudi</button>
                </div>`);
            overlay.querySelector('.s-now').onclick = () => syncNow();
            overlay.querySelector('.s-pass').onclick = () => {
                overlay.remove();
                let o = openModal(`
                    <h3>🔑 Cambia parola d'ordine</h3>
                    <div class="sync-text">L'archivio online viene ricreato con la nuova parola d'ordine e quello vecchio eliminato. Sugli altri dispositivi ti verrà chiesta quella nuova.</div>
                    ${passFieldsHtml('setup')}
                    ${PASS_WARNING}
                    <div class="sync-error" role="alert"></div>
                    <div class="modal-actions">
                        <button class="btn-cancel k-later" type="button">Annulla</button>
                        <button class="btn-confirm k-ok" type="button">🔐 Cambia</button>
                    </div>`);
                bindPassFields(o);
                o.querySelector('.k-later').onclick = () => o.remove();
                o.querySelector('.k-ok').onclick = async () => {
                    let pass = readPass(o, 'setup');
                    if (pass === null) return;
                    let b = o.querySelector('.k-ok');
                    b.disabled = true;
                    b.textContent = 'Attendi…';
                    try {
                        await syncNow();   // prima prende le ultime modifiche con la parola d'ordine attuale
                        if (syncState !== 'ok') throw new Error('sync');
                        let info = { salt: newSalt(), iter: KDF_ITER };
                        await storeKey(await deriveKey(pass, info.salt, info.iter), info);
                        sync.needsMigration = true;
                        sync.rekey = true;
                        sync.dirty = true;
                        saveSync();
                        o.remove();
                        await syncNow();
                        if (syncState === 'ok') showToast('🔑 Parola d\'ordine cambiata', 'success');
                    } catch (e) {
                        o.querySelector('.sync-error').textContent = e && e.message === 'sync' ? 'Sincronizzazione non riuscita: riprova quando sei online' : syncErrorText(e);
                        b.disabled = false;
                        b.textContent = '🔐 Cambia';
                    }
                };
                o.querySelector('.k-pass').focus();
            };
            overlay.querySelector('.s-off').onclick = () => {
                if (!confirm('Scollegare questo dispositivo? I dati restano sia qui sia online, ma non verranno più sincronizzati.')) return;
                disconnectSync();
                overlay.remove();
            };
            overlay.querySelector('.s-close').onclick = () => overlay.remove();
            return;
        }

        // Primo collegamento: chiave di GitHub, poi la parola d'ordine
        let overlay = openModal(`
            <h3>☁️ Sincronizzazione</h3>
            <div class="sync-text">I dati vengono salvati nel tuo account GitHub, cifrati con una parola d'ordine che conosci solo tu, così li ritrovi su tutti i dispositivi. Serve una chiave di accesso, da creare una volta sola:</div>
            <ol class="sync-steps">
                <li><a href="https://github.com/settings/tokens/new?scopes=gist&amp;description=Attivita%20spesa%20visite" target="_blank" rel="noopener">Apri la pagina di GitHub per creare la chiave</a></li>
                <li>Scegli la scadenza, premi "Generate token" e copia la chiave</li>
                <li>Incollala qui sotto, su ogni dispositivo</li>
            </ol>
            <label class="modal-field">Chiave di accesso
                <input type="text" class="s-token" placeholder="ghp_..." autocomplete="off" autocapitalize="off" spellcheck="false">
            </label>
            <div class="sync-error" role="alert"></div>
            <div class="modal-actions">
                <button class="btn-cancel s-close" type="button">Annulla</button>
                <button class="btn-confirm s-connect" type="button">Avanti</button>
            </div>`);
        let input = overlay.querySelector('.s-token');
        let err = overlay.querySelector('.sync-error');
        let btn = overlay.querySelector('.s-connect');
        overlay.querySelector('.s-close').onclick = () => overlay.remove();
        btn.onclick = async () => {
            let token = input.value.trim();
            if (!token) { err.textContent = 'Incolla la chiave creata su GitHub'; return; }
            if (!cryptoOk()) { err.textContent = syncErrorText({ code: 'crypto' }); return; }
            btn.disabled = true;
            btn.textContent = 'Controllo…';
            err.textContent = '';
            try {
                sync = { token, gistId: '', base: 0, dirty: false, lastOk: 0, needsMigration: false };
                let found = await findArchive();
                let raw = { kind: 'none' };
                if (found) { sync.gistId = found.id; raw = await readRemoteRaw(); }
                overlay.remove();
                showConnectPass(raw);
            } catch (e) {
                disconnectSync();
                err.textContent = syncErrorText(e) + '. Controlla la chiave e riprova.';
                btn.disabled = false;
                btn.textContent = 'Avanti';
            }
        };
        input.focus();
    }

    // Secondo passo del collegamento: parola d'ordine esistente (archivio cifrato) o nuova
    function showConnectPass(raw) {
        let mode = raw.kind === 'enc' ? 'enter' : 'setup';
        let overlay = openModal(`
            <h3>${mode === 'enter' ? '🔒 Parola d\'ordine dei dati' : '🔐 Scegli la parola d\'ordine'}</h3>
            <div class="sync-text">${mode === 'enter'
                ? 'Nel tuo account c\'è già un archivio cifrato dell\'app. Inserisci la parola d\'ordine che hai scelto sull\'altro dispositivo.'
                : raw.kind === 'plain'
                    ? 'Nel tuo account c\'è un archivio dell\'app ancora in chiaro. Scegli una parola d\'ordine: verrà sostituito da uno cifrato e quello vecchio eliminato.'
                    : 'Scegli la parola d\'ordine con cui cifrare i dati prima che partano dal telefono.'}</div>
            ${passFieldsHtml(mode)}
            ${mode === 'setup' ? PASS_WARNING : ''}
            <div class="sync-error" role="alert"></div>
            <div class="modal-actions">
                <button class="btn-cancel k-later" type="button">Annulla</button>
                <button class="btn-confirm k-ok" type="button">${mode === 'enter' ? '🔓 Collega' : '🔐 Collega'}</button>
            </div>`);
        overlay.onclick = null;
        bindPassFields(overlay);
        let ok = overlay.querySelector('.k-ok');
        let err = overlay.querySelector('.sync-error');
        overlay.querySelector('.k-later').onclick = () => { disconnectSync(); overlay.remove(); };
        ok.onclick = async () => {
            let pass = readPass(overlay, mode);
            if (pass === null) return;
            ok.disabled = true;
            ok.textContent = 'Attendi…';
            err.textContent = '';
            try {
                let remote = null;
                if (mode === 'enter') {
                    let info = { salt: raw.env.salt, iter: Number(raw.env.iter) || KDF_ITER };
                    let key = await deriveKey(pass, info.salt, info.iter);
                    remote = await tryDecrypt(raw.env, key);
                    if (!remote) {
                        err.textContent = 'Parola d\'ordine sbagliata';
                        ok.disabled = false;
                        ok.textContent = '🔓 Collega';
                        return;
                    }
                    await storeKey(key, info);
                } else {
                    let info = { salt: newSalt(), iter: KDF_ITER };
                    await storeKey(await deriveKey(pass, info.salt, info.iter), info);
                    if (raw.kind === 'plain') { remote = raw.data; sync.needsMigration = true; }
                }
                overlay.remove();
                if (remote) { saveSync(); showSyncChoice(remote); return; }
                if (!dataUpdatedAt) dataUpdatedAt = Date.now();
                writeLocal();
                await pushRemote();   // crea l'archivio cifrato
                sync.lastOk = Date.now();
                saveSync();
                setSyncState('ok');
                showToast('🔐 Sincronizzazione attiva e cifrata', 'success');
            } catch (e) {
                disconnectSync();
                overlay.remove();
                showToast('❌ ' + syncErrorText(e), 'error');
            }
        };
        overlay.querySelector('.k-pass').focus();
    }
    document.getElementById('syncBtn').onclick = showSyncModal;

    // ---------- GOOGLE CALENDAR (collegamento diretto) ----------
    // Ogni attività con data diventa un evento del calendario principale. Le modifiche passano
    // nei due sensi; se la stessa attività è cambiata da entrambe le parti, vince la modifica più recente.
    const GOOGLE_CLIENT_ID = '742653328373-c3ejaihbn3rja3k069mifj0e0u7unj72.apps.googleusercontent.com';
    const GOOGLE_ORIGIN = 'https://lucioros.github.io';
    const GCAL_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
    const GCAL_API = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
    const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Rome'; } catch (e) { return 'Europe/Rome'; } })();
    let gTokenClient = null, gBusy = false, gAgain = false, gError = '', gTimer = null;
    let gCalTz = '';   // fuso orario impostato in Google Calendar

    function gLinked() { return lsGet('spesaflow_glinked') === '1'; }
    function gOriginOk() { return location.origin === GOOGLE_ORIGIN; }
    function gToken() {
        try {
            let t = JSON.parse(lsGet('spesaflow_gtoken') || 'null');
            return (t && t.exp > Date.now()) ? t.token : '';
        } catch (e) { return ''; }
    }
    function gClearToken() { lsSet('spesaflow_gtoken', ''); }

    function gcalSoon() {
        if (!gLinked() || !gToken()) { renderGcalBtn(); return; }
        clearTimeout(gTimer);
        gTimer = setTimeout(gcalReconcile, 1500);
    }

    async function gapi(url, opts) {
        opts = opts || {};
        let headers = { 'Authorization': 'Bearer ' + gToken() };
        if (opts.body) headers['Content-Type'] = 'application/json';
        let r = await fetch(url, { method: opts.method || 'GET', headers, body: opts.body, cache: 'no-store' });
        if (r.status === 401) gClearToken();
        if (!r.ok) { let e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
        return (r.status === 204) ? null : r.json();
    }

    function localStamp(d) {
        return `${isoDay(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`;
    }

    function eventBody(t) {
        let b = {
            summary: (t.done ? '✅ ' : '') + t.text,
            description: 'Dall\'app Attività, spesa e visite',
            status: 'confirmed',
            location: t.place || '',
            extendedProperties: { private: { spesaflowApp: '1', spesaflowId: String(t.id) } },
            reminders: t.rem === null || t.rem === undefined
                ? { useDefault: true }
                : { useDefault: false, overrides: t.rem.map(m => ({ method: 'popup', minutes: m })) }
        };
        if (t.time) {
            let start = dueMoment(t), end = new Date(start.getTime() + 3600000);
            b.start = { dateTime: localStamp(start), timeZone: TZ, date: null };
            b.end = { dateTime: localStamp(end), timeZone: TZ, date: null };
        } else {
            let d = parseDay(t.date);
            b.start = { date: t.date, dateTime: null, timeZone: null };
            b.end = { date: isoDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)), dateTime: null, timeZone: null };
        }
        return JSON.stringify(b);
    }

    // Come appare un evento di Google tradotto in attività
    function eventFields(ev) {
        let summary = String(ev.summary || '');
        let done = /^✅/.test(summary);
        let text = summary.replace(/^✅\s*/, '').trim();
        let date = '', time = '';
        if (ev.start && ev.start.dateTime) {
            let d = new Date(ev.start.dateTime);
            date = isoDay(d);
            time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
        } else if (ev.start && ev.start.date) {
            date = ev.start.date;
        } else return null;
        let rem = (!ev.reminders || ev.reminders.useDefault) ? null
            : normRem((ev.reminders.overrides || []).map(o => o.minutes));
        return { text, date, time, done, rem, place: ev.location ? String(ev.location) : '' };
    }

    function differs(t, f) {
        return t.text !== f.text || t.date !== f.date || t.time !== f.time || !!t.done !== f.done ||
            JSON.stringify(normRem(t.rem)) !== JSON.stringify(f.rem) || (t.place || '') !== f.place;
    }

    async function listLinkedEvents() {
        let items = [], pageToken = '';
        do {
            let q = new URLSearchParams({ privateExtendedProperty: 'spesaflowApp=1', showDeleted: 'true', maxResults: '2500' });
            if (pageToken) q.set('pageToken', pageToken);
            let r = await gapi(GCAL_API + '?' + q.toString());
            if (r && r.timeZone && !pageToken) gCalTz = r.timeZone;
            items.push(...((r && r.items) || []));
            pageToken = (r && r.nextPageToken) || '';
        } while (pageToken);
        return items;
    }

    // Google mostra gli orari nel fuso impostato nel calendario: se è diverso da quello
    // del dispositivo, gli eventi sono all'ora giusta ma appaiono spostati.
    function tzMismatchText() {
        if (!gCalTz || gCalTz === TZ) return '';
        try {
            let sample = new Date();
            sample.setHours(19, 0, 0, 0);
            let here = sample.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
            let there = sample.toLocaleTimeString('it-IT', { timeZone: gCalTz, hour: '2-digit', minute: '2-digit' });
            if (here === there) return '';
            return `Il tuo Google Calendar usa il fuso orario «${gCalTz}», mentre questo dispositivo usa «${TZ}». Per questo su Google gli orari appaiono spostati (le ${here} diventano le ${there}), anche se l'evento è all'ora giusta. Per sistemarlo: in Google Calendar apri Impostazioni → Generali → Fuso orario e scegli «(GMT+02:00) Ora dell'Europa centrale - Roma».`;
        } catch (e) { return ''; }
    }

    function warnTzOnce() {
        let msg = tzMismatchText();
        let key = gCalTz + '|' + TZ;
        if (!msg || lsGet('spesaflow_tzwarn') === key) return;
        lsSet('spesaflow_tzwarn', key);
        let o = openModal(`<h3>🕒 Orari spostati su Google Calendar</h3>
            <div class="gcal-note">${esc(msg)}</div>
            <div class="modal-actions"><button class="btn-confirm" type="button">Ho capito</button></div>`);
        o.querySelector('.btn-confirm').onclick = () => o.remove();
    }

    async function gcalReconcile() {
        if (!gLinked() || !gOriginOk() || !gToken()) { renderGcalBtn(); return; }
        if (gBusy) { gAgain = true; return; }
        gBusy = true;
        gError = '';
        renderGcalBtn();
        let changed = false, fromGoogle = 0;
        try {
            // 1. eventi delle attività eliminate nell'app
            for (let id of gDeletes.slice()) {
                try { await gapi(GCAL_API + '/' + encodeURIComponent(id), { method: 'DELETE' }); }
                catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
                gDeletes = gDeletes.filter(x => x !== id);
                changed = true;
            }

            // 2. com'è la situazione su Google
            let events = await listLinkedEvents();
            let byId = new Map(events.map(ev => [ev.id, ev]));
            let linked = todos.filter(t => t.gEventId);
            let gone = linked.filter(t => { let ev = byId.get(t.gEventId); return !ev || ev.status === 'cancelled'; });
            if (gone.length && !events.length) {
                // nessuno degli eventi collegati esiste: quasi certamente è un altro account Google
                let e = new Error('account'); e.code = 'account'; throw e;
            }
            if (gone.length) {
                let ok = gone.length < 3 || confirm(`📆 Su Google Calendar risultano eliminate ${gone.length} attività. Eliminarle anche dall'app?\n(Annulla = le tengo nell'app, scollegate da Google)`);
                for (let t of gone) {
                    if (ok) todos = todos.filter(x => x !== t);
                    else { t.gEventId = ''; t.gSynced = ''; t.gSkip = true; }
                }
                changed = true;
                fromGoogle += gone.length;
            }

            // 3. allinea attività ed eventi
            for (let t of todos.slice()) {
                if (t.gEventId) {
                    let ev = byId.get(t.gEventId);
                    if (!ev || ev.status === 'cancelled') continue;
                    if (!t.date) {   // data tolta nell'app: l'evento non serve più
                        try { await gapi(GCAL_API + '/' + encodeURIComponent(t.gEventId), { method: 'DELETE' }); }
                        catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
                        t.gEventId = ''; t.gSynced = '';
                        changed = true;
                        continue;
                    }
                    let f = eventFields(ev);
                    let googleChanged = ev.updated !== t.gSynced;
                    let localChanged = f ? differs(t, f) : true;
                    if (!localChanged) {
                        if (googleChanged) { t.gSynced = ev.updated; changed = true; }
                        continue;
                    }
                    if (googleChanged && f && Date.parse(ev.updated) > (t.mod || 0)) {
                        Object.assign(t, f);   // vince la modifica fatta su Google
                        t.gSynced = ev.updated;
                        changed = true;
                        fromGoogle++;
                    } else {
                        let up = await gapi(GCAL_API + '/' + encodeURIComponent(t.gEventId), { method: 'PATCH', body: eventBody(t) });
                        t.gSynced = up.updated;
                        changed = true;
                    }
                } else if (t.date && !t.gcal && !t.gSkip) {
                    let ev = await gapi(GCAL_API, { method: 'POST', body: eventBody(t) });
                    t.gEventId = ev.id;
                    t.gSynced = ev.updated;
                    changed = true;
                }
            }
            lsSet('spesaflow_glast', String(Date.now()));
            setTimeout(warnTzOnce, 300);
        } catch (e) {
            if (e.code === 'account') gError = 'Non trovo le attività su questo account Google: collega lo stesso account usato la prima volta';
            else if (e.status === 401) gError = '';   // permesso scaduto: basta toccare "Aggiorna"
            else if (e.status === 403) gError = 'Google ha negato l\'accesso al calendario: scollega e ricollega dando il permesso';
            else gError = 'Nessuna connessione con Google: riprovo più tardi';
        }
        if (changed) { save(); renderTodos(); }
        if (fromGoogle) showToast('📆 Aggiornate le modifiche fatte su Google Calendar');
        gBusy = false;
        renderGcalBtn();
        if (gAgain) { gAgain = false; gcalSoon(); }
    }

    function onGoogleToken(resp) {
        if (!resp || resp.error) {
            gError = 'Accesso a Google non completato';
            renderGcalBtn();
            return;
        }
        if (!google.accounts.oauth2.hasGrantedAllScopes(resp, GCAL_SCOPE)) {
            showToast('⚠️ Serve il permesso di gestire gli eventi del calendario: riprova e spunta la casella', 'error');
            return;
        }
        lsSet('spesaflow_gtoken', JSON.stringify({ token: resp.access_token, exp: Date.now() + (Number(resp.expires_in) || 3600) * 1000 - 60000 }));
        gError = '';
        let first = !gLinked();
        lsSet('spesaflow_glinked', '1');
        if (first) {
            let existing = todos.filter(t => t.date && !t.gEventId && !t.gcal && !t.gSkip);
            let manual = todos.filter(t => t.date && !t.gEventId && t.gcal).length;
            let what = existing.length === 1 ? 'l\'attività con data già presente' : `le ${existing.length} attività con data già presenti`;
            let excl = manual === 1 ? 'Quella già inviata con il vecchio pulsante resta esclusa' : `Le ${manual} già inviate con il vecchio pulsante restano escluse`;
            if (existing.length && !confirm(`📆 Google Calendar collegato! Vuoi aggiungere anche ${what} nell'app?` +
                (manual ? `\n(${excl}, per non creare doppioni.)` : ''))) {
                existing.forEach(t => { t.gSkip = true; });
                save();
            }
            showToast('✅ Google Calendar collegato', 'success');
        }
        renderTodos();
        gcalReconcile();
    }

    // Chiede a Google il permesso (va chiamata dal tocco di un pulsante, altrimenti il browser blocca la finestra)
    function gcalAuth() {
        if (!gOriginOk()) {
            showToast('Il collegamento funziona solo aprendo l\'app da lucioros.github.io/Note', 'error');
            return;
        }
        if (!gTokenClient) {
            if (!(window.google && google.accounts && google.accounts.oauth2)) {
                showToast('❌ Servizio Google non raggiungibile: controlla la connessione e riprova', 'error');
                return;
            }
            gTokenClient = google.accounts.oauth2.initTokenClient({
                client_id: GOOGLE_CLIENT_ID,
                scope: GCAL_SCOPE,
                callback: onGoogleToken,
                error_callback: () => { gError = ''; renderGcalBtn(); showToast('Accesso a Google annullato'); }
            });
        }
        gTokenClient.requestAccessToken({ prompt: '' });
    }

    function gcalDisconnect() {
        let tok = gToken();
        try { if (tok && window.google && google.accounts && google.accounts.oauth2) google.accounts.oauth2.revoke(tok, () => {}); } catch (e) { /* non importante */ }
        gClearToken();
        lsSet('spesaflow_glinked', '');
        gError = '';
        renderTodos();
    }

    function renderGcalBtn() {
        let b = document.getElementById('gcalBtn');
        if (!b) return;
        if (!gLinked()) b.textContent = '🔗 Collega Google Calendar';
        else if (gBusy) b.textContent = '⏳ Google Calendar…';
        else if (gError) b.textContent = '⚠️ Google Calendar';
        else if (!gToken()) b.textContent = '🔄 Aggiorna Google Calendar';
        else b.textContent = '✅ Google Calendar';
    }

    function gcalModalHtml(t, googleDay) {
        if (gLinked()) {
            if (t.gEventId) return `<div class="gcal-linked">🔗 Collegata a Google Calendar: modifiche ed eliminazione si aggiornano anche lì.</div>`;
            if (t.date && (t.gcal || t.gSkip)) {
                return `<div class="gcal-note">${t.gcal ? 'Inviata a Google Calendar con il vecchio pulsante: è una copia non collegata.' : 'Non collegata a Google Calendar.'} <a href="#" class="m-link">Collegala</a>${t.gcal ? ' (poi elimina a mano su Google la copia vecchia).' : ''}</div>`;
            }
            if (t.date) return `<div class="gcal-linked">🔗 Verrà aggiunta a Google Calendar.</div>`;
            return `<div class="gcal-linked">Senza data non compare su Google Calendar.</div>`;
        }
        let html = '';
        if (t.gcal) html += `<div class="gcal-note">📆 Questa attività è già stata inviata a Google Calendar. Se la modifichi qui, l'evento su Google <b>non</b> cambia da solo: aggiornalo o eliminalo anche lì. <a href="${esc(googleDay)}" target="_blank" rel="noopener">Apri quel giorno in Google Calendar</a></div>`;
        if (!t.done) html += `<a class="m-gcal ${t.gcal ? 'sent' : ''}" href="#" target="_blank" rel="noopener">${t.gcal ? '📆 Già inviata a Google Calendar · invia di nuovo' : '📆 Aggiungi a Google Calendar'}</a>`;
        return html;
    }

    function showGcalModal() {
        if (!gOriginOk()) {
            let o = openModal(`<h3>📆 Google Calendar</h3>
                <div class="sync-text">Il collegamento con Google Calendar funziona solo aprendo l'app dal suo indirizzo:<br><b>https://lucioros.github.io/Note/</b></div>
                <div class="modal-actions"><button class="btn-cancel" type="button">Chiudi</button></div>`);
            o.querySelector('.btn-cancel').onclick = () => o.remove();
            return;
        }
        if (!gLinked()) {
            let o = openModal(`<h3>📆 Collega Google Calendar</h3>
                <div class="sync-text">Le attività con data diventano eventi del tuo Google Calendar. Se le modifichi o le elimini (qui o su Google), si aggiornano anche dall'altra parte, e ricevi le notifiche di Google anche ad app chiusa.</div>
                <div class="sync-text">Al primo accesso Google dirà che <b>l'app non è verificata</b>: è normale per un'app personale, premi "Continua" e consenti l'accesso al calendario. Ogni dispositivo va collegato una volta, con lo stesso account Google.</div>
                <div class="modal-actions">
                    <button class="btn-cancel g-close" type="button">Annulla</button>
                    <button class="btn-confirm g-go" type="button">Accedi con Google</button>
                </div>`);
            o.querySelector('.g-close').onclick = () => o.remove();
            o.querySelector('.g-go').onclick = () => { o.remove(); gcalAuth(); };
            return;
        }
        if (!gToken()) { gcalAuth(); return; }   // permesso scaduto: lo richiede subito (tocco dell'utente)
        let last = Number(lsGet('spesaflow_glast')) || 0;
        let o = openModal(`<h3>📆 Google Calendar</h3>
            <div class="sync-status">${gError ? '⚠️ ' + esc(gError) : '✅ Collegato' + (last ? ` (ultimo allineamento: ${esc(fmtMoment(last))})` : '')}</div>
            ${tzMismatchText() ? `<div class="gcal-note">🕒 ${esc(tzMismatchText())}</div>` : ''}
            <div class="sync-text">Le modifiche passano da sole nei due sensi mentre l'app è aperta. Il permesso di Google dura circa un'ora: quando scade, il pulsante diventa "🔄 Aggiorna" e basta toccarlo.</div>
            <div class="modal-actions">
                <button class="btn-confirm g-now" type="button">🔄 Aggiorna ora</button>
                <button class="btn-delete g-off" type="button">Scollega</button>
            </div>
            <div class="modal-actions"><button class="btn-cancel g-close" type="button">Chiudi</button></div>`);
        o.querySelector('.g-now').onclick = () => { o.remove(); gcalReconcile(); };
        o.querySelector('.g-off').onclick = () => {
            if (!confirm('Scollegare Google Calendar da questo dispositivo? Gli eventi già creati restano su Google.')) return;
            o.remove();
            gcalDisconnect();
        };
        o.querySelector('.g-close').onclick = () => o.remove();
    }
    document.getElementById('gcalBtn').onclick = showGcalModal;

    // ---------- VISITE ----------
    // Persone da visitare: nome, indirizzo, posizione, note e storico delle visite.
    // La "prossima visita" è un'attività del Calendario collegata alla persona (todoId),
    // così compare nel calendario e, se collegato, su Google Calendar con le sue notifiche.
    var visitQuery = '';

    function hasCoords(p) {
        return typeof p.lat === 'number' && typeof p.lng === 'number';
    }

    function personPlace(p) {
        if (p.address) return p.address;
        if (hasCoords(p)) return `${p.lat},${p.lng}`;
        return '';
    }

    function mapsQuery(p) {
        if (hasCoords(p)) return `${p.lat},${p.lng}`;
        return p.address || '';
    }

    function mapsOpenUrl(p) {
        if (hasCoords(p)) return `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lng}`;
        if (p.mapsUrl) return p.mapsUrl;
        if (p.address) return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.address)}`;
        return '';
    }

    function mapsDirUrl(p) {
        let q = mapsQuery(p);
        if (q) return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(q)}`;
        return p.mapsUrl || '';
    }

    function mapEmbedUrl(p) {
        let q = mapsQuery(p);
        if (!q) return '';
        return `https://maps.google.com/maps?q=${encodeURIComponent(q)}&z=${hasCoords(p) ? 17 : 15}&output=embed`;
    }

    // Estrae le coordinate da un link di Google Maps o da "45.46, 9.19"
    function parseMapsLink(str) {
        let s = String(str || '').trim();
        try { s = decodeURIComponent(s); } catch (e) { /* lascia com'è */ }
        let patterns = [
            /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/,
            /@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/,
            /[?&](?:q|query|ll|destination|center)=(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/,
            /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/
        ];
        for (let re of patterns) {
            let m = s.match(re);
            if (m) {
                let lat = parseFloat(m[1]), lng = parseFloat(m[2]);
                if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
            }
        }
        return null;
    }

    function nextVisitTodo(p) {
        if (!p.todoId) return null;
        let t = todos.find(t => t.id === p.todoId);
        return (t && !t.done && t.date) ? t : null;
    }

    function lastVisitDate(p) {
        return p.log.reduce((max, e) => (e.date > max ? e.date : max), '');
    }

    function shortDay(iso) {
        let d = parseDay(iso);
        let opts = { day: 'numeric', month: 'short' };
        if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
        return d.toLocaleDateString('it-IT', opts);
    }

    // Crea, aggiorna o toglie l'attività "prossima visita" nel calendario
    function syncVisitTodo(p, date, time) {
        let t = p.todoId ? todos.find(t => t.id === p.todoId) : null;
        let text = '👥 Visita: ' + p.name;
        let place = personPlace(p);
        if (date) {
            if (t && !t.done) updateTodo(t.id, { text, date, time: time || '', place, visitId: p.id });
            else p.todoId = addTodo(text, date, time || '', undefined, { place, visitId: p.id }) || 0;
        } else if (t && !t.done) {
            removeTodo(t.id);
            p.todoId = 0;
        }
    }

    function saveVisits() {
        save();
        renderVisits();
    }

    function renderVisits() {
        let list = document.getElementById('visitList');
        if (!list) return;
        let q = norm(visitQuery.trim());
        let items = visits.filter(p => !q || [p.name, p.address, p.phone, p.notes, ...p.log.map(e => e.text)].some(x => norm(x).includes(q)));

        if (!visits.length) {
            list.innerHTML = `<div class="todo-empty">👥 Nessuna persona per ora.<br>Tocca "➕ Nuova" per aggiungere chi visitare.</div>`;
            return;
        }
        if (!items.length) {
            list.innerHTML = `<div class="todo-empty">🔍 Nessuna persona trovata per "${esc(visitQuery.trim())}"</div>`;
            return;
        }

        let planned = [], others = [];
        items.forEach(p => (nextVisitTodo(p) ? planned : others).push(p));
        let key = p => { let t = nextVisitTodo(p); return t.date + (t.time || '99:99'); };
        planned.sort((a, b) => key(a).localeCompare(key(b)));
        others.sort((a, b) => byText(a.name, b.name));

        let card = (p) => {
            let t = nextVisitTodo(p);
            let group = t ? dateInfo(t).group : 'none';
            let last = lastVisitDate(p);
            let chips = '';
            if (t) chips += `<span class="visit-chip ${group}">📅 ${esc(dateInfo(t).label)}${t.time ? ' · ' + esc(t.time) : ''}</span>`;
            if (last) chips += `<span class="visit-chip">🗒️ Ultima: ${esc(shortDay(last))}</span>`;
            if (p.log.length) chips += `<span class="visit-chip">${p.log.length === 1 ? '1 visita' : p.log.length + ' visite'}</span>`;
            let dir = mapsDirUrl(p);
            return `<div class="visit-card ${group}" data-visit-open="${p.id}" role="button">
                    <div class="visit-main">
                        <div class="visit-name">${esc(p.name)}</div>
                        ${p.address ? `<div class="visit-addr">📍 ${esc(p.address)}</div>` : (hasCoords(p) || p.mapsUrl ? '<div class="visit-addr">📍 Posizione salvata</div>' : '')}
                        ${chips ? `<div class="visit-meta">${chips}</div>` : ''}
                    </div>
                    ${p.phone ? `<a class="visit-btn" href="tel:${esc(p.phone.replace(/[^\d+]/g, ''))}" aria-label="Chiama">📞</a>` : ''}
                    ${dir ? `<a class="visit-btn" href="${esc(dir)}" target="_blank" rel="noopener" aria-label="Indicazioni stradali">🧭</a>` : ''}
                </div>`;
        };

        let html = '';
        if (planned.length) html += `<div class="cal-section">📅 Da visitare (${planned.length})</div>${planned.map(card).join('')}`;
        if (others.length) html += `<div class="cal-section">👥 ${planned.length ? 'Altre persone' : 'Persone'} (${others.length})</div>${others.map(card).join('')}`;
        list.innerHTML = html;
    }

    document.getElementById('visitList').onclick = (e) => {
        if (e.target.closest('a')) return;   // il link alle indicazioni si apre da solo
        let c = e.target.closest('[data-visit-open]');
        if (c) showPersonModal(Number(c.dataset.visitOpen));
    };
    document.getElementById('visitSearch').oninput = (e) => { visitQuery = e.target.value || ''; renderVisits(); };
    document.getElementById('visitAddBtn').onclick = () => showPersonModal(0);

    function showPersonModal(id) {
        let existing = id ? visits.find(p => p.id === id) : null;
        if (id && !existing) return;
        // si lavora su una copia: diventa definitiva con "Salva" (o "Registra visita")
        let draft = existing ? JSON.parse(JSON.stringify(existing))
            : { id: 0, name: '', address: '', phone: '', lat: null, lng: null, mapsUrl: '', notes: '', log: [], todoId: 0, created: Date.now() };
        let next = existing ? nextVisitTodo(existing) : null;

        let overlay = openModal(`
            <h3 class="p-title">${existing ? '👤 ' + esc(existing.name) : '➕ Nuova persona'}</h3>
            <label class="modal-field">Nome *
                <input type="text" class="p-name" value="${esc(draft.name)}" autocomplete="off">
            </label>
            <label class="modal-field">Indirizzo
                <input type="text" class="p-addr" value="${esc(draft.address)}" placeholder="Via, numero civico, città" autocomplete="off">
            </label>
            <label class="modal-field">Telefono (facoltativo)
                <input type="tel" class="p-phone" value="${esc(draft.phone)}" autocomplete="off">
            </label>
            <div class="rem-box p-loc"></div>
            <div class="modal-row">
                <label class="modal-field">Prossima visita
                    <input type="date" class="p-date" value="${next ? esc(next.date) : ''}">
                </label>
                <label class="modal-field">Ora
                    <input type="time" class="p-time" value="${next ? esc(next.time) : ''}">
                </label>
            </div>
            <div class="rem-hint">La prossima visita compare nel Calendario${gLinked() ? ' e su Google Calendar, con l\'indirizzo' : ''}.</div>
            <label class="modal-field">Note
                <textarea class="p-notes" rows="3" placeholder="Interessi, argomenti trattati, pubblicazioni lasciate…">${esc(draft.notes)}</textarea>
            </label>
            <div class="p-log-title">🗒️ Visite fatte</div>
            <div class="p-add-log">
                <input type="date" class="pl-date" value="${isoDay(new Date())}" aria-label="Data della visita">
                <textarea class="pl-text" rows="2" placeholder="Com'è andata la visita, cosa avete letto, di cosa parlare la prossima volta…"></textarea>
                <button type="button" class="rem-add pl-add">➕ Registra visita</button>
            </div>
            <div class="p-log-list"></div>
            <div class="sync-error" role="alert"></div>
            <div class="modal-actions">
                ${existing ? '<button class="btn-delete p-del" type="button">🗑️ Elimina</button>' : ''}
                <button class="btn-cancel p-cancel" type="button">Annulla</button>
                <button class="btn-confirm p-save" type="button">✅ Salva</button>
            </div>`);
        overlay.querySelector('.qty-modal').classList.add('modal-wide');
        let q = sel => overlay.querySelector(sel);

        let readFields = () => {
            draft.name = q('.p-name').value.trim();
            draft.address = q('.p-addr').value.trim();
            draft.phone = q('.p-phone').value.trim();
            draft.notes = q('.p-notes').value.trim();
        };

        let drawLoc = () => {
            readFields();
            let embed = mapEmbedUrl(draft);
            let status = hasCoords(draft) ? '✅ Posizione precisa salvata'
                : draft.mapsUrl ? '✅ Link di Google Maps salvato'
                : draft.address ? 'Mappa dell\'indirizzo (nessun punto preciso salvato)'
                : 'Nessuna posizione salvata';
            let open = mapsOpenUrl(draft);
            let search = draft.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(draft.address)}` : 'https://www.google.com/maps';
            q('.p-loc').innerHTML = `<div class="rem-title">📍 Posizione</div>
                <div class="loc-status">${esc(status)}</div>
                ${embed ? `<iframe class="loc-map" src="${esc(embed)}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" title="Mappa"></iframe>` : ''}
                <div class="loc-actions">
                    <button type="button" class="loc-btn pl-here">📍 Sono qui</button>
                    <button type="button" class="loc-btn pl-paste">🔗 Incolla link</button>
                    ${open ? `<a class="loc-btn" href="${esc(open)}" target="_blank" rel="noopener">🗺️ Apri in Maps</a>` : `<a class="loc-btn" href="${esc(search)}" target="_blank" rel="noopener">🔍 Cerca su Maps</a>`}
                    ${mapsDirUrl(draft) ? `<a class="loc-btn" href="${esc(mapsDirUrl(draft))}" target="_blank" rel="noopener">🧭 Indicazioni</a>` : ''}
                    ${(hasCoords(draft) || draft.mapsUrl) ? '<button type="button" class="loc-btn pl-clear">✖ Togli</button>' : ''}
                </div>
                <div class="pl-paste-row" style="display:none;">
                    <input type="text" class="pl-link" placeholder="Incolla il link di Google Maps o le coordinate" autocomplete="off">
                    <button type="button" class="loc-btn pl-link-ok">OK</button>
                </div>
                <div class="rem-hint">Per un punto preciso: davanti alla casa tocca "📍 Sono qui", oppure in Google Maps tieni premuto sul punto, tocca "Condividi", copia il link e incollalo qui.</div>`;
        };

        let drawLog = () => {
            let entries = draft.log.slice().sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
            q('.p-log-title').textContent = `🗒️ Visite fatte (${entries.length})`;
            q('.p-log-list').innerHTML = entries.length ? entries.map(e => `<div class="log-item">
                    <div class="log-body">
                        <div class="log-date">${esc(parseDay(e.date).toLocaleDateString('it-IT', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }))}</div>
                        ${e.text ? `<div class="log-text">${esc(e.text)}</div>` : ''}
                    </div>
                    <button type="button" class="rem-del" data-log-del="${e.id}" aria-label="Elimina questa visita">✖</button>
                </div>`).join('') : '<div class="cal-empty">Nessuna visita registrata.</div>';
        };

        // Rende definitive le modifiche; restituisce false se manca il nome
        let persist = () => {
            readFields();
            if (!draft.name) {
                q('.sync-error').textContent = 'Scrivi almeno il nome';
                q('.p-name').focus();
                return false;
            }
            q('.sync-error').textContent = '';
            let p = visits.find(v => v.id === draft.id);
            if (!p) {
                draft.id = uid();
                p = draft;
                visits.push(p);
            } else {
                Object.assign(p, draft);
            }
            syncVisitTodo(p, q('.p-date').value || '', q('.p-time').value || '');
            draft.todoId = p.todoId;
            saveVisits();
            q('.p-title').textContent = '👤 ' + p.name;
            return true;
        };

        overlay.onclick = (e) => {
            if (e.target === overlay) { overlay.remove(); return; }
            let el = e.target;
            if (el.closest('.pl-here')) {
                if (!navigator.geolocation) { showToast('❌ Questo dispositivo non fornisce la posizione', 'error'); return; }
                showToast('📍 Rilevo la posizione…');
                navigator.geolocation.getCurrentPosition((pos) => {
                    draft.lat = Math.round(pos.coords.latitude * 1e6) / 1e6;
                    draft.lng = Math.round(pos.coords.longitude * 1e6) / 1e6;
                    draft.mapsUrl = '';
                    drawLoc();
                    showToast(`✅ Posizione rilevata (precisione circa ${Math.round(pos.coords.accuracy)} m)`, 'success');
                }, (err) => {
                    showToast(err && err.code === 1 ? '❌ Permesso di posizione negato: attivalo nelle impostazioni del browser' : '❌ Posizione non disponibile: riprova all\'aperto', 'error');
                }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
            } else if (el.closest('.pl-paste')) {
                let row = q('.pl-paste-row');
                row.style.display = row.style.display === 'none' ? '' : 'none';
                if (row.style.display === '') q('.pl-link').focus();
            } else if (el.closest('.pl-link-ok')) {
                let val = q('.pl-link').value.trim();
                if (!val) return;
                let c = parseMapsLink(val);
                if (c) { draft.lat = c.lat; draft.lng = c.lng; draft.mapsUrl = ''; drawLoc(); showToast('✅ Posizione salvata', 'success'); }
                else if (/^https?:\/\//i.test(val)) { draft.lat = null; draft.lng = null; draft.mapsUrl = val; drawLoc(); showToast('✅ Link di Google Maps salvato', 'success'); }
                else showToast('❌ Non riconosco il link: incolla quello copiato da "Condividi" in Google Maps', 'error');
            } else if (el.closest('.pl-clear')) {
                draft.lat = null; draft.lng = null; draft.mapsUrl = '';
                drawLoc();
            } else if (el.closest('.pl-add')) {
                let text = q('.pl-text').value.trim();
                let date = q('.pl-date').value || isoDay(new Date());
                draft.log.push({ id: uid(), date, text });
                // la visita in programma è stata fatta: si segna come fatta nel calendario
                let t = draft.todoId ? todos.find(t => t.id === draft.todoId) : null;
                let closed = false;
                if (t && !t.done && t.date <= date) {
                    q('.p-date').value = '';
                    q('.p-time').value = '';
                    updateTodo(t.id, { done: true });
                    draft.todoId = 0;
                    closed = true;
                }
                if (!persist()) { draft.log.pop(); return; }
                q('.pl-text').value = '';
                drawLog();
                showToast(closed ? '✅ Visita registrata: puoi fissare la prossima' : '✅ Visita registrata', 'success');
                if (closed) q('.p-date').focus();
            } else if (el.closest('[data-log-del]')) {
                if (!confirm('Eliminare questa visita dallo storico?')) return;
                let lid = Number(el.closest('[data-log-del]').dataset.logDel);
                draft.log = draft.log.filter(e => e.id !== lid);
                if (visits.some(v => v.id === draft.id)) persist();
                drawLog();
            } else if (el.closest('.p-save')) {
                if (persist()) { overlay.remove(); showToast('✅ Salvato', 'success'); }
            } else if (el.closest('.p-cancel')) {
                overlay.remove();
            } else if (el.closest('.p-del')) {
                let p = visits.find(v => v.id === draft.id);
                if (!p) return;
                let t = nextVisitTodo(p);
                if (!confirm(`🗑️ Eliminare ${p.name} e tutto il suo storico?` + (t ? '\nVerrà tolta anche la prossima visita dal calendario.' : ''))) return;
                if (t) removeTodo(t.id);
                visits = visits.filter(v => v.id !== p.id);
                overlay.remove();
                saveVisits();
                showToast('🗑️ Persona eliminata');
            }
        };
        q('.p-addr').onchange = drawLoc;
        overlay.onkeydown = (e) => {
            if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('pl-link')) { e.preventDefault(); q('.pl-link-ok').click(); }
        };

        drawLoc();
        drawLog();
        if (!existing) q('.p-name').focus();
    }

    // Dalla finestra di un'attività del calendario: apre la scheda della persona
    function visitLinkHtml(t) {
        let p = t.visitId ? visits.find(v => v.id === t.visitId) : null;
        if (!p) return '';
        let dir = mapsDirUrl(p);
        return `<div class="modal-actions">
                <button type="button" class="btn-cancel m-person">👥 Scheda di ${esc(p.name)}</button>
                ${dir ? `<a class="loc-btn" href="${esc(dir)}" target="_blank" rel="noopener">🧭 Indicazioni</a>` : ''}
            </div>`;
    }

    // ---------- INSTALLAZIONE SUL DISPOSITIVO ----------
    // Android, computer (Chrome, Edge, Samsung Internet): pulsante "Installa" con la finestra del browser.
    // iPhone/iPad: il browser non lo permette dall'app, quindi spieghiamo i due tocchi da fare.
    let installPrompt = null;

    function isInstalled() {
        return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    }

    function isIOS() {
        return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    }

    // Quale browser è: serve per spiegare dove si trova il comando "Installa"
    function browserKind() {
        let ua = navigator.userAgent;
        if (isIOS()) return 'ios';
        if (/Android/i.test(ua)) {
            if (/SamsungBrowser/i.test(ua)) return 'samsung';
            if (/Firefox/i.test(ua)) return 'firefox-android';
            if (/Chrome/i.test(ua)) return 'chrome-android';
            return '';
        }
        if (/Edg\//.test(ua)) return 'edge';
        if (/OPR\//.test(ua)) return '';
        if (/Chrome\//.test(ua)) return 'chrome';
        return '';   // per esempio Firefox su computer, che non installa app web
    }

    function renderInstall() {
        let btn = document.getElementById('installBtn');
        let banner = document.getElementById('installBanner');
        if (isInstalled()) { btn.style.display = 'none'; banner.style.display = 'none'; return; }
        let can = !!installPrompt || !!browserKind();
        btn.style.display = can ? '' : 'none';
        let snooze = Number(lsGet('spesaflow_install_snooze')) || 0;
        if (!can || Date.now() < snooze) { banner.style.display = 'none'; return; }
        banner.style.display = '';
        banner.innerHTML = `<span>📲 <b>Installa l'app</b> su questo dispositivo: si apre dalla schermata Home come un'app, anche senza connessione.</span>
            <span class="banner-actions">
                <button type="button" class="primary" data-inst="go">Installa</button>
                <button type="button" data-inst="later">Non ora</button>
            </span>`;
    }

    function showIOSInstall() {
        let o = openModal(`<h3>📲 Installa su iPhone o iPad</h3>
            <ol class="sync-steps">
                <li>Apri questa pagina con <b>Safari</b></li>
                <li>Tocca il pulsante <b>Condividi</b> (il quadrato con la freccia ⬆️), in basso o in alto</li>
                <li>Scorri e scegli <b>Aggiungi alla schermata Home</b>, poi <b>Aggiungi</b></li>
            </ol>
            <div class="sync-text">L'icona dell'app comparirà sulla schermata Home e l'app si aprirà a schermo intero.</div>
            <div class="modal-actions"><button class="btn-confirm" type="button">Ho capito</button></div>`);
        o.querySelector('.btn-confirm').onclick = () => o.remove();
    }

    async function startInstall() {
        if (installPrompt) {
            let p = installPrompt;
            installPrompt = null;
            p.prompt();
            try {
                let choice = await p.userChoice;
                if (choice && choice.outcome === 'dismissed') lsSet('spesaflow_install_snooze', String(Date.now() + 14 * DAY));
            } catch (e) { /* niente */ }
            renderInstall();
        } else if (isIOS()) {
            showIOSInstall();
        } else {
            showBrowserInstall();
        }
    }

    // Quando il browser non ha ancora preparato la sua finestra di installazione:
    // spieghiamo dove si trova il comando nel menu
    function showBrowserInstall() {
        let k = browserKind();
        let steps = {
            'chrome': `<li>Nella barra degli indirizzi, a destra, clicca l'icona <b>Installa</b> (un piccolo schermo con una freccia ⬇️)</li>
                <li>Se non la vedi: menu <b>⋮</b> in alto a destra → <b>Trasmetti, salva e condividi</b> → <b>Installa Attività, spesa e visite…</b> (o "Installa pagina come app…")</li>
                <li>Conferma con <b>Installa</b></li>`,
            'edge': `<li>Nella barra degli indirizzi clicca l'icona <b>App disponibile</b> (quadratini con il +)</li>
                <li>Se non la vedi: menu <b>⋯</b> → <b>App</b> → <b>Installa Attività, spesa e visite</b></li>
                <li>Conferma con <b>Installa</b></li>`,
            'chrome-android': `<li>Tocca il menu <b>⋮</b> in alto a destra</li>
                <li>Scegli <b>Installa app</b> (o <b>Aggiungi a schermata Home</b> → <b>Installa</b>)</li>`,
            'samsung': `<li>Tocca il menu <b>≡</b> in basso a destra</li>
                <li>Scegli <b>Aggiungi pagina a</b> → <b>Schermata Home</b></li>`,
            'firefox-android': `<li>Tocca il menu <b>⋮</b></li>
                <li>Scegli <b>Installa</b> (o <b>Aggiungi alla schermata principale</b>)</li>`
        }[k] || '';
        let where = (k === 'chrome' || k === 'edge') ? 'nel menu Start e sulla barra delle applicazioni' : 'sulla schermata Home';
        let o = openModal(`<h3>📲 Installa l'app</h3>
            <ol class="sync-steps">${steps}</ol>
            <div class="sync-text">L'app comparirà ${where} e si aprirà in una finestra sua, anche senza connessione. Se è già installata, la trovi lì.</div>
            <div class="modal-actions"><button class="btn-confirm" type="button">Ho capito</button></div>`);
        o.querySelector('.btn-confirm').onclick = () => o.remove();
    }

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();   // la proposta la mostra l'app, con il suo pulsante
        installPrompt = e;
        renderInstall();
    });
    window.addEventListener('appinstalled', () => {
        installPrompt = null;
        renderInstall();
        showToast('✅ App installata: la trovi sulla schermata Home', 'success');
    });
    document.getElementById('installBtn').onclick = startInstall;
    document.getElementById('installBanner').onclick = (e) => {
        let b = e.target.closest('[data-inst]');
        if (!b) return;
        if (b.dataset.inst === 'go') startInstall();
        else { lsSet('spesaflow_install_snooze', String(Date.now() + 14 * DAY)); renderInstall(); }
    };

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => { /* l'app funziona comunque online */ });
        });
    }

    // ---------- SCHEDE ----------
    function setTab(tab) {
        if (tab === 'todo') tab = 'cal';
        if (!['spesa', 'cal', 'visit'].includes(tab)) tab = 'spesa';
        [['spesa', 'viewSpesa', 'tabSpesa'], ['cal', 'viewCal', 'tabCal'], ['visit', 'viewVisit', 'tabVisit']].forEach(([key, view, btn]) => {
            document.getElementById(view).style.display = key === tab ? '' : 'none';
            document.getElementById(btn).classList.toggle('active', key === tab);
        });
        if (tab !== 'spesa') renderTodos();   // aggiorna "Oggi" / "In ritardo" se è cambiato giorno
        lsSet('spesaflow_tab', tab);
    }
    document.getElementById('tabSpesa').onclick = () => setTab('spesa');
    document.getElementById('tabCal').onclick = () => setTab('cal');
    document.getElementById('tabVisit').onclick = () => setTab('visit');

    // ---------- PULSANTI IN ALTO ----------
    document.getElementById('resetBtn').onclick = () => {
        if (!confirm('⚠️ Reset eliminerà tutti i dati (spesa, calendario e visite)' + (syncOn() ? ', anche sugli altri dispositivi sincronizzati' : '') + '. Continuare?')) return;
        loadDefaults();
        commit();
        showToast('✅ Reset completato', 'success');
    };

    document.getElementById('clearCartBtn').onclick = () => {
        if (!cart.length) return;
        if (!confirm('🗑️ Svuotare tutto il carrello?')) return;
        clearCart();
        showToast('✅ Carrello svuotato', 'success');
    };

    document.getElementById('finishBtn').onclick = finishShopping;
    document.getElementById('shareBtn').onclick = shareCart;
    document.getElementById('backupBtn').onclick = backupData;
    document.getElementById('restoreBtn').onclick = () => document.getElementById('fileInput').click();
    document.getElementById('fileInput').onchange = (e) => {
        if (e.target.files.length > 0) {
            restoreData(e.target.files[0]);
            e.target.value = '';
        }
    };

    // ---------- CARICAMENTO DATI ----------
    (function init() {
        let loaded = false;
        try {
            let raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
                let p = JSON.parse(raw);
                categories = p.categories;
                notes = p.notes;
                cart = p.cart;
                todos = p.todos;
                gDeletes = p.gDeletes;
                visits = p.visits;
                dataUpdatedAt = Number(p.updatedAt) || 0;
                normalizeData();
                loadUiState();
                loaded = true;
            }
        } catch (e) {
            loaded = false;
        }
        if (!loaded) loadDefaults();
        // primo disegno: non conta come modifica, altrimenti aprire l'app sovrascriverebbe i dati online
        ensureContainers();
        pruneCart();
        writeLocal();
        render();
        renderTodos();
        loadSync();
        setSyncState(syncOn() ? 'ok' : 'off');
        loadKey().then(() => syncNow());
        setInterval(() => { if (!document.hidden) syncNow(); }, 60000);
        window.addEventListener('online', () => syncNow());
        setTab(lsGet('spesaflow_tab'));
        renderBackupBanner();
        renderInstall();
        renderNotifyBtn();
        renderGcalBtn();
        gcalReconcile();
        setInterval(() => { if (!document.hidden) gcalReconcile(); }, 120000);
        checkDue();
        setInterval(checkDue, 30000);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) { checkDue(); renderBackupBanner(); syncNow(); gcalReconcile(); }
        });
    })();
