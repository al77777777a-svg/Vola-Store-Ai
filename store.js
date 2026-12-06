'use strict';
/**
 * Inventory + orders + tickets, saved in one small JSON file (DATA_DIR/store.json).
 * No Discord code in here, so it is easy to test.
 *
 *   items   : { key: { name, codes: [gift links ...], priceMinor, currency } }   key = the item name in lower case
 *   proofs  : { fingerprints: [...], hashes: [...] }   payment screenshots already used (a proof works once)
 *   orders  : { id:  { id, channelId, buyerId, itemKey, amountMinor, currency, status, ... } }
 *   tickets : { channelId: { ownerId } }
 *
 * Everything is synchronous, so two staff members can never get the same gift link.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const keyOf = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');

/** "a b\nc, d" -> ['a','b','c','d'] (gift links never contain spaces) */
function splitCodes(text) {
    return String(text || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

class Store {
    constructor(file) {
        this.file = file;
        this.data = { items: {}, orders: {}, tickets: {}, proofs: { fingerprints: [], hashes: [] } };
        this.load();
    }

    load() {
        try {
            if (this.file && fs.existsSync(this.file)) {
                const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                this.data = {
                    items: parsed.items || {},
                    orders: parsed.orders || {},
                    tickets: parsed.tickets || {},
                    proofs: { fingerprints: parsed.proofs?.fingerprints || [], hashes: parsed.proofs?.hashes || [] },
                };
            }
        } catch (err) {
            // never overwrite a file we could not read - keep a copy so nothing is lost
            console.error(`❌ Could not read ${this.file}: ${err.message}`);
            try { fs.copyFileSync(this.file, `${this.file}.broken-${Date.now()}`); } catch { /* ignore */ }
        }
    }

    save() {
        if (!this.file) return; // in-memory only (tests)
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
        fs.renameSync(tmp, this.file); // atomic: a crash can't leave half a file
    }

    // ================= [ Inventory ] =================
    /** adds gift links to an item (creates the item if it is new). Skips links that are already in stock. */
    addStock(name, codes) {
        const key = keyOf(name);
        if (!key) throw new Error('item name is empty');
        const item = this.data.items[key] || (this.data.items[key] = { name: String(name).trim(), codes: [] });
        const have = new Set(item.codes);
        let added = 0;
        for (const code of codes) {
            if (!have.has(code)) { item.codes.push(code); have.add(code); added++; }
        }
        this.save();
        return { item, added, skipped: codes.length - added };
    }

    /** price in minor units (3000 = 30.00). Creates nothing: the item must exist. */
    setPrice(name, priceMinor, currency = 'AED') {
        const item = this.getItem(name);
        if (!item) return null;
        item.priceMinor = priceMinor;
        item.currency = currency;
        this.save();
        return item;
    }

    removeItem(name) {
        const key = keyOf(name);
        const existed = Boolean(this.data.items[key]);
        delete this.data.items[key];
        this.save();
        return existed;
    }

    getItem(name) { return this.data.items[keyOf(name)] || null; }

    listItems() {
        return Object.entries(this.data.items).map(([key, item]) => ({
            key, name: item.name, stock: item.codes.length,
            priceMinor: item.priceMinor ?? null, currency: item.currency || 'AED',
        }));
    }

    /** the one item whose name is written inside the text (e.g. "#50 nitro"), or null if none / more than one */
    findItemInText(text) {
        const lower = String(text || '').toLowerCase();
        const hits = this.listItems().filter((item) => item.key && lower.includes(item.key));
        if (hits.length === 0) return null;
        // "nitro basic" and "nitro": the longest name wins
        hits.sort((a, b) => b.key.length - a.key.length);
        if (hits.length > 1 && hits[0].key.length === hits[1].key.length) return null;
        return hits[0];
    }

    /** takes one gift link out of stock. Returns { code, left } or null when the item is empty / unknown. */
    takeCode(name) {
        const item = this.getItem(name);
        if (!item || item.codes.length === 0) return null;
        const code = item.codes.shift();
        this.save();
        return { code, left: item.codes.length };
    }

    /** puts a link back (used when we could not deliver it) */
    returnCode(name, code) {
        const item = this.getItem(name);
        if (!item) return;
        item.codes.unshift(code);
        this.save();
    }

    // ================= [ Orders ] =================
    newId() {
        let id;
        do { id = crypto.randomBytes(4).toString('hex'); } while (this.data.orders[id]);
        return id;
    }

    createOrder(order) {
        const id = order.id || this.newId();
        this.data.orders[id] = {
            id,
            channelId: order.channelId || null,
            buyerId: order.buyerId || null,
            itemKey: order.itemKey ? keyOf(order.itemKey) : null,
            amountMinor: order.amountMinor,
            currency: order.currency,
            createdBy: order.createdBy || null,
            source: order.source || 'staff', // 'staff' = made with /pay or #price, 'auto' = the customer pressed a buy button
            messageId: null,
            attempts: 0,
            createdAt: new Date().toISOString(),
            status: 'pending',
            confirmedBy: null,
            confirmedAt: null,
            delivered: false,
        };
        this.save();
        return this.data.orders[id];
    }

    getOrder(id) { return this.data.orders[id] || null; }

    /** pending -> paid, once. A second press returns { ok:false, reason:'already' } */
    confirmOrder(id, staffId) {
        const order = this.getOrder(id);
        if (!order) return { ok: false, reason: 'missing' };
        if (order.status !== 'pending') return { ok: false, reason: 'already', order };
        order.status = 'paid';
        order.confirmedBy = staffId;
        order.confirmedAt = new Date().toISOString();
        this.save();
        return { ok: true, order };
    }

    setOrderMessage(id, messageId) {
        const order = this.getOrder(id);
        if (order) { order.messageId = messageId; this.save(); }
    }

    /** the newest unpaid order of this buyer in this ticket */
    pendingOrderFor(channelId, buyerId) {
        const list = Object.values(this.data.orders)
            .filter((o) => o.status === 'pending' && o.channelId === channelId && (!buyerId || o.buyerId === buyerId));
        list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return list[0] || null;
    }

    /** a new buy button press replaces the old unpaid invoices of that ticket */
    cancelPending(channelId) {
        for (const o of Object.values(this.data.orders)) {
            if (o.status === 'pending' && o.channelId === channelId && o.source === 'auto') o.status = 'cancelled';
        }
        this.save();
    }

    bumpAttempts(id) {
        const order = this.getOrder(id);
        if (!order) return 0;
        order.attempts += 1;
        this.save();
        return order.attempts;
    }

    // ================= [ Used payment proofs ] =================
    isProofUsed({ fingerprint, hash }) {
        const p = this.data.proofs;
        return Boolean((fingerprint && p.fingerprints.includes(fingerprint)) || (hash && p.hashes.includes(hash)));
    }

    recordProof({ fingerprint, hash }) {
        const p = this.data.proofs;
        if (fingerprint) p.fingerprints.push(fingerprint);
        if (hash) p.hashes.push(hash);
        // keep the file small: the newest 5000 are enough (a payment page older than that is rejected by its time anyway)
        if (p.fingerprints.length > 5000) p.fingerprints.splice(0, p.fingerprints.length - 5000);
        if (p.hashes.length > 5000) p.hashes.splice(0, p.hashes.length - 5000);
        this.save();
    }

    markDelivered(id) {
        const order = this.getOrder(id);
        if (order) { order.delivered = true; this.save(); }
    }

    // ================= [ Tickets ] =================
    setTicket(channelId, ownerId) {
        this.data.tickets[channelId] = { ownerId: ownerId || null };
        this.save();
    }

    getTicket(channelId) { return this.data.tickets[channelId] || null; }
}

module.exports = { Store, keyOf, splitCodes };
