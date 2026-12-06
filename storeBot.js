'use strict';
/**
 * Store part of the bot (same bot, same process as the payment invoices).
 *
 * Fully automatic sale:
 *   1. a ticket opens            -> welcome message with one button per item ("Nitro - 18.99 AED")
 *   2. the customer presses one  -> an invoice with Pay Now is created for him
 *   3. he pays and sends a screenshot of the payment page in the ticket
 *   4. the AI reads the screenshot, verify.js checks it against the invoice
 *   5. all good -> the gift link is sent, the owner gets a private message (with the screenshot),
 *                  the buyer is mentioned in the admins' room
 *      not sure  -> staff are told (screenshot attached) and press "تأكيد الدفع" themselves
 *
 * Staff can still make invoices by hand (/pay or "#50 nitro") and always have the manual confirm button.
 *
 * `ctx` = { config, store, client, readProof? }   (readProof exists only when an AI key is set)
 */
const crypto = require('crypto');
const {
    EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, OverwriteType,
} = require('discord.js');
const price = require('./price');
const { splitCodes } = require('./store');
const { verifyProof, parseScreenTime, REASONS } = require('./verify');

const EPHEMERAL = MessageFlags.Ephemeral;
const CONFIRM_PREFIX = 'pay_confirm:';
const BUY_PREFIX = 'buy:';
const GREEN = '#2ECC71';
const MAX_ATTEMPTS = 5;                       // screenshots per invoice before staff must look
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
// problems that look like cheating: the customer is not told exactly what was noticed, staff are told at once
const SUSPICIOUS = new Set(['tamper', 'duplicate', 'not_ziina', 'total', 'time_future', 'time_before']);

const hasStaffRole = (member, roleId) => Boolean(member?.roles?.cache?.has?.(roleId));
const money = (order) => `${price.formatMinor(order.amountMinor)} ${order.currency}`;
const autoEnabled = (ctx) => Boolean(ctx.readProof && ctx.config.PAYMENT_RECEIVER);

/** the green "confirm" button that is added next to Pay Now (manual fallback for staff) */
function confirmButton(orderId) {
    return new ButtonBuilder()
        .setCustomId(`${CONFIRM_PREFIX}${orderId}`)
        .setLabel('تأكيد الدفع')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success);
}

/** adds the confirm button to the invoice row (the invoice has one row with Pay Now) */
function addConfirmButton(invoice, orderId) {
    const row = invoice.components?.[0];
    if (row?.addComponents) row.addComponents(confirmButton(orderId));
    else invoice.components = [new ActionRowBuilder().addComponents(confirmButton(orderId))];
    return invoice;
}

// ================= [ Ticket greeting ] =================
const prefixesOf = (config) => String(config.TICKET_PREFIX || 'ticket')
    .split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);

function isTicketName(name, config) {
    const lower = String(name || '').toLowerCase();
    return prefixesOf(config).some((prefix) => lower.startsWith(prefix));
}

/** the person who opened the ticket = the member that was given access to the new channel */
function findTicketOwner(channel, botId) {
    const overwrites = channel.permissionOverwrites?.cache;
    if (!overwrites) return null;
    const found = overwrites.find((o) => o.type === OverwriteType.Member && o.id !== botId);
    return found ? found.id : null;
}

const priceText = (item) => (item.priceMinor ? `${price.formatMinor(item.priceMinor)} ${item.currency}` : null);

function stockText(store) {
    const items = store.listItems();
    if (!items.length) return 'المتجر ما فيه أغراض حالياً.';
    return items
        .map((item) => {
            const p = priceText(item);
            return item.stock > 0 ? `✅ **${item.name}**${p ? ` — ${p}` : ''}` : `❌ **${item.name}** — خلص`;
        })
        .join('\n');
}

/** one button per item that can be bought now (has a price and is in stock) */
function buyRows(store) {
    const buttons = store.listItems()
        .filter((item) => item.stock > 0 && item.priceMinor && `${BUY_PREFIX}${item.key}`.length <= 100)
        .slice(0, 10)
        .map((item) => new ButtonBuilder()
            .setCustomId(`${BUY_PREFIX}${item.key}`)
            .setLabel(`${item.name} — ${priceText(item)}`.slice(0, 80))
            .setEmoji('🛒')
            .setStyle(ButtonStyle.Primary));
    const rows = [];
    for (let i = 0; i < buttons.length; i += 5) rows.push(new ActionRowBuilder().addComponents(...buttons.slice(i, i + 5)));
    return rows;
}

async function handleChannelCreate(channel, ctx, { delayMs = 1500, sleep } = {}) {
    const { config, store, client } = ctx;
    if (!channel?.guildId || channel.guildId !== config.GUILD_ID) return;
    if (!channel.isTextBased?.() || !isTicketName(channel.name, config)) return;

    // give the ticket bot a moment to set the permissions and send its own message first
    await (sleep || ((ms) => new Promise((r) => setTimeout(r, ms))))(delayMs);

    const ownerId = findTicketOwner(channel, client?.user?.id);
    store.setTicket(channel.id, ownerId);

    const rows = buyRows(store);
    const embed = new EmbedBuilder()
        .setColor('#4E86E4')
        .setTitle('🛒 أهلاً فيك في المتجر')
        .setDescription([
            ownerId ? `هلا والله <@${ownerId}>! نورت 👋` : 'هلا والله! نورتنا 👋',
            rows.length ? 'اضغط على الغرض اللي تبيه تحت، وبتطلع لك الفاتورة.' : 'قل لنا شو تبي تطلب، وواحد من الستاف بيرسل لك رابط الدفع.',
            '',
            '**المتوفر عندنا:**',
            stockText(store),
        ].join('\n'))
        .setFooter({ text: config.FOOTER_TEXT || '' });
    await channel.send({
        embeds: [embed],
        components: rows,
        allowedMentions: { users: ownerId ? [ownerId] : [] },
    });
}

// ================= [ Orders ] =================
/**
 * Saves the order for an invoice a staff member made by hand and puts the confirm button on it.
 * @returns the invoice (with the extra button)
 */
function attachOrder(invoice, ctx, { channelId, staffId, amountMinor, currency, itemKey = null, buyerId = null }) {
    const { store } = ctx;
    const ticket = store.getTicket(channelId);
    const order = store.createOrder({
        channelId,
        createdBy: staffId,
        amountMinor,
        currency,
        itemKey,
        buyerId: buyerId || ticket?.ownerId || null,
        source: 'staff',
    });
    return addConfirmButton(invoice, order.id);
}

/** the customer pressed "Nitro - 18.99 AED": make the invoice */
async function handleBuy(interaction, ctx) {
    const { config, store } = ctx;
    const key = interaction.customId.slice(BUY_PREFIX.length);
    const item = store.getItem(key);
    const ticket = store.getTicket(interaction.channelId);
    const isStaff = hasStaffRole(interaction.member, config.REQUIRED_ROLE_ID);

    if (ticket?.ownerId && interaction.user.id !== ticket.ownerId && !isStaff) {
        return interaction.reply({ content: '❌ هذا التكت مو لك.', flags: EPHEMERAL });
    }
    if (!item || !item.priceMinor) {
        return interaction.reply({ content: '❌ هذا الغرض مو متوفر حالياً.', flags: EPHEMERAL });
    }
    if (item.codes.length === 0) {
        return interaction.reply({ content: `❌ **${item.name}** خلص من المخزون، جرب بعد شوي.`, flags: EPHEMERAL });
    }

    const buyerId = (isStaff && ticket?.ownerId) ? ticket.ownerId : interaction.user.id;
    store.cancelPending(interaction.channelId); // a new choice replaces the old unpaid invoice
    const order = store.createOrder({
        channelId: interaction.channelId,
        buyerId,
        itemKey: key,
        amountMinor: item.priceMinor,
        currency: item.currency,
        createdBy: interaction.user.id,
        source: 'auto',
    });

    const invoice = ctx.buildInvoice({ amountMinor: order.amountMinor, currency: order.currency, discountPercent: 0 }, config);
    addConfirmButton(invoice, order.id);
    const steps = autoEnabled(ctx)
        ? ['1️⃣ اضغط **Pay Now** وادفع.', '2️⃣ بعد الدفع **صوّر الشاشة** (لازم يبين فيها التاريخ والوقت) وارسلها هنا في التكت.', '3️⃣ بنتأكد من الدفع وتوصلك الحاجة أوتوماتيك ✅']
        : ['1️⃣ اضغط **Pay Now** وادفع.', '2️⃣ ارسل صورة الدفع هنا، والستاف بيأكد ويسلمك ✅'];
    await interaction.reply({
        ...invoice,
        content: [`<@${buyerId}> طلبك: **${item.name}** — **${money(order)}**`, ...steps].join('\n'),
        allowedMentions: { users: [buyerId] },
    });
    try {
        const sent = await interaction.fetchReply?.();
        if (sent?.id) store.setOrderMessage(order.id, sent.id);
    } catch { /* the invoice is sent; only the "turn green" step is lost */ }
    return undefined;
}

// ================= [ Delivery + notifications ] =================
async function dmOrNull(client, userId, payload) {
    try {
        const user = await client.users.fetch(userId);
        await user.send(payload);
        return true;
    } catch { return false; }
}

async function deliver(order, ctx, interaction) {
    const { store, client } = ctx;
    const result = { status: 'none', left: null, itemName: null };
    if (!order.itemKey) return result; // no item was chosen for this invoice

    const item = store.getItem(order.itemKey);
    result.itemName = item?.name || order.itemKey;
    const taken = store.takeCode(order.itemKey);
    if (!taken) { result.status = 'out_of_stock'; return result; }
    result.left = taken.left;

    const text = `🎁 **${result.itemName}**\n${taken.code}\n\nشكراً لك! 💙`;
    let sent = false;
    if (order.buyerId) {
        sent = await dmOrNull(client, order.buyerId, { content: text });
        if (!sent) {
            // DMs closed: send it in the ticket instead
            try {
                const channel = await client.channels.fetch(order.channelId);
                await channel.send({ content: `<@${order.buyerId}>\n${text}`, allowedMentions: { users: [order.buyerId] } });
                sent = true;
                result.status = 'delivered_in_ticket';
            } catch { /* handled below */ }
        } else {
            result.status = 'delivered_dm';
        }
    }
    if (!sent) {
        // nobody to send it to: give it to the staff member who pressed the button, only he can see it
        try {
            await interaction.followUp({ content: `ما عرفت مين العميل. هذا الغرض سلمه له يدوي:\n${text}`, flags: EPHEMERAL });
            result.status = 'given_to_staff';
        } catch {
            store.returnCode(order.itemKey, taken.code); // never lose a gift link
            result.status = 'failed';
            result.left += 1;
        }
    }
    if (['delivered_dm', 'delivered_in_ticket'].includes(result.status)) store.markDelivered(order.id);
    return result;
}

const DELIVERY_TEXT = {
    delivered_dm: '📬 انرسل للعميل في الخاص',
    delivered_in_ticket: '📬 انرسل في التكت (الخاص مقفل)',
    given_to_staff: '⚠️ ما عرفنا العميل — انعطى للستاف يسلمه يدوي',
    out_of_stock: '❌ المخزون خلص — سلّمه يدوي',
    failed: '❌ ما قدرنا نسلمه — الرابط رجع للمخزون',
    none: 'ℹ️ ما انحدد غرض للفاتورة — ما تم تسليم تلقائي',
};

const who = (id) => (id === 'auto' ? '🤖 تحقق أوتوماتيك' : `<@${id}>`);

async function notify(order, ctx, delivery, { proof = null, read = null } = {}) {
    const { config, client } = ctx;
    const buyer = order.buyerId ? `<@${order.buyerId}>` : 'غير معروف';
    const item = delivery.itemName ? `\n🛍️ الغرض: **${delivery.itemName}**` : '';

    if (config.OWNER_ID) {
        const lines = [
            '✅ **تم الدفع**',
            `💰 المبلغ: **${money(order)}**`,
            `👤 العميل: ${buyer}${item}`,
            `🧑‍💼 أكّده: ${who(order.confirmedBy)}`,
            DELIVERY_TEXT[delivery.status],
            `🧾 رقم الطلب: \`${order.id}\``,
        ];
        if (read) {
            lines.push(`🔎 اللي قراه البوت: المستلم **${read.receiver}** · المبلغ **${read.amount}** · المجموع **${read.total}** · الوقت **${read.datetime}**`);
        }
        if (delivery.left === 0) lines.push(`⚠️ **${delivery.itemName}** خلص من المخزون!`);
        const payload = { content: lines.join('\n') };
        if (proof) payload.files = [{ attachment: proof.buffer, name: proof.name }];
        const ok = await dmOrNull(client, config.OWNER_ID, payload);
        if (!ok) console.warn('⚠️  Could not send the owner a private message (is OWNER_ID right, and are his DMs open?)');
    }

    if (config.ADMIN_CHANNEL_ID) {
        try {
            const channel = await client.channels.fetch(config.ADMIN_CHANNEL_ID);
            const what = delivery.itemName ? ` اشترى **${delivery.itemName}**` : ' دفع';
            const users = [order.buyerId].filter(Boolean);
            await channel.send({
                content: `🛒 ${buyer}${what} — **${money(order)}** ✅ تم الدفع (${order.confirmedBy === 'auto' ? '🤖 أوتوماتيك' : `أكّده <@${order.confirmedBy}>`})`,
                allowedMentions: { users },
            });
        } catch (err) {
            console.warn(`⚠️  Could not post in the admins' room: ${err.message}`);
        }
    }
}

/** staff must look at this payment (screenshot attached). They press "تأكيد الدفع" under the invoice if the money arrived. */
async function notifyReview(order, ctx, { reasons, proof, read, title }) {
    const { config, client } = ctx;
    const link = order.messageId ? `https://discord.com/channels/${config.GUILD_ID}/${order.channelId}/${order.messageId}` : `<#${order.channelId}>`;
    const lines = [
        `🔎 **${title}**`,
        `👤 العميل: ${order.buyerId ? `<@${order.buyerId}>` : 'غير معروف'}`,
        `💰 الفاتورة: **${money(order)}**${order.itemKey ? ` — ${order.itemKey}` : ''}`,
        reasons.length ? `⚠️ السبب: ${reasons.map((r) => REASONS[r] || r).join('، ')}` : null,
        read ? `🔎 قراه البوت: المستلم **${read.receiver}** · المبلغ **${read.amount}** · المجموع **${read.total}** · الوقت **${read.datetime}**` : null,
        `إذا الفلوس وصلت في زينة، اضغط **✅ تأكيد الدفع** تحت الفاتورة: ${link}`,
    ].filter(Boolean);
    const payload = { content: lines.join('\n') };
    if (proof) payload.files = [{ attachment: proof.buffer, name: proof.name }];

    if (config.ADMIN_CHANNEL_ID) {
        try {
            const channel = await client.channels.fetch(config.ADMIN_CHANNEL_ID);
            await channel.send({ ...payload, allowedMentions: { parse: [] } });
        } catch (err) { console.warn(`⚠️  Could not post in the admins' room: ${err.message}`); }
    }
    if (config.OWNER_ID) await dmOrNull(client, config.OWNER_ID, payload);
}

/** the invoice message turns green (best effort: if it was deleted nothing breaks) */
async function markInvoicePaid(order, ctx) {
    if (!order.messageId) return;
    try {
        const channel = await ctx.client.channels.fetch(order.channelId);
        const msg = await channel.messages.fetch(order.messageId);
        const embed = EmbedBuilder.from(msg.embeds[0]).setColor(GREEN).setTitle('✅ تم الدفع');
        await msg.edit({ embeds: [embed], components: [] });
    } catch { /* ignore */ }
}

// ================= [ Buttons: confirm (staff) and buy (customer) ] =================
async function handleButton(interaction, ctx) {
    const id = interaction.customId || '';
    if (id.startsWith(BUY_PREFIX)) return handleBuy(interaction, ctx);
    if (!id.startsWith(CONFIRM_PREFIX)) return undefined;
    const { config, store } = ctx;

    if (!hasStaffRole(interaction.member, config.REQUIRED_ROLE_ID)) {
        return interaction.reply({ content: '❌ بس الستاف يقدرون يأكدون الدفع.', flags: EPHEMERAL });
    }

    const result = store.confirmOrder(id.slice(CONFIRM_PREFIX.length), interaction.user.id);
    if (!result.ok) {
        const content = result.reason === 'already'
            ? '⚠️ هذي الفاتورة انأكد دفعها من قبل.'
            : '❌ ما لقيت هذا الطلب (يمكن انمسحت بيانات البوت).';
        return interaction.reply({ content, flags: EPHEMERAL });
    }
    const { order } = result;

    // 1) the invoice turns green and the buttons go away (answers Discord at once)
    const embed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor(GREEN)
        .setTitle('✅ تم الدفع');
    await interaction.update({ embeds: [embed], components: [] });

    // 2) give the item, 3) tell the owner and the admins
    const delivery = await deliver(order, ctx, interaction);
    await notify(order, ctx, delivery);
    return undefined;
}

// ================= [ The payment screenshot ] =================
const isImage = (a) => /^image\/(png|jpe?g|webp)$/i.test(String(a?.contentType || '').split(';')[0]);

async function download(url, maxBytes = MAX_IMAGE_BYTES, fetchImpl = globalThis.fetch) {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error('image too big');
    return buffer;
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** customer-friendly text for the reasons that are safe to tell him */
function customerReasons(reasons) {
    return reasons.filter((r) => !SUSPICIOUS.has(r)).map((r) => `• ${REASONS[r] || r}`).join('\n');
}

async function handleProof(message, ctx, { fetchImpl } = {}) {
    const { config, store } = ctx;
    if (message.author?.bot || !message.guildId || message.guildId !== config.GUILD_ID) return;
    if (!autoEnabled(ctx)) return;
    const attachment = [...(message.attachments?.values?.() ?? [])].find(isImage);
    if (!attachment) return;
    if (!store.getTicket(message.channelId)) return;
    const order = store.pendingOrderFor(message.channelId, message.author.id);
    if (!order) return;

    ctx.inFlight = ctx.inFlight || new Set();
    if (ctx.inFlight.has(order.id)) return; // the previous picture of this invoice is still being checked
    ctx.inFlight.add(order.id);
    try {
        await processProof(message, attachment, order, ctx, fetchImpl);
    } finally {
        ctx.inFlight.delete(order.id);
    }
}

async function processProof(message, attachment, order, ctx, fetchImpl) {
    const { config, store } = ctx;
    const reply = (content) => message.reply({ content, allowedMentions: { repliedUser: false } }).catch(() => {});

    const attempts = store.bumpAttempts(order.id);
    if (attempts > MAX_ATTEMPTS) {
        await reply('وصلت الحد الأقصى من المحاولات. الستاف بيراجع طلبك 🙏');
        return;
    }
    await message.react?.('👀').catch(() => {});

    let buffer;
    try {
        buffer = await download(attachment.url, MAX_IMAGE_BYTES, fetchImpl);
    } catch (err) {
        await reply('ما قدرت أحمّل الصورة، جرب ترسلها مرة ثانية (أقل من 8MB).');
        return;
    }
    const proof = { buffer, name: attachment.name || 'payment.png' };
    const hash = sha256(buffer);

    if (store.isProofUsed({ hash })) {
        await reply('ما قدرت أتحقق من هذي الصورة.');
        await notifyReview(order, ctx, { reasons: ['duplicate'], proof, title: 'صورة دفع مكررة' });
        return;
    }

    let read;
    try {
        read = await ctx.readProof(buffer, String(attachment.contentType || 'image/png').split(';')[0]);
    } catch (err) {
        console.error(`❌ Payment screenshot could not be read: ${err.message}`);
        await reply('ما قدرت أفحص الصورة الحين، الستاف بيراجعها ويسلمك 🙏');
        await notifyReview(order, ctx, { reasons: [], proof, title: 'ما قدر البوت يقرا الصورة (الذكاء الاصطناعي ما رد)' });
        return;
    }

    const verdict = verifyProof(read.data, order, config, {
        isDuplicate: (fingerprint) => store.isProofUsed({ fingerprint }),
    });
    const overLimit = config.AUTO_MAX_AMOUNT > 0 && order.amountMinor / 100 > config.AUTO_MAX_AMOUNT;

    if (verdict.ok && !overLimit) {
        const confirmed = store.confirmOrder(order.id, 'auto');
        if (!confirmed.ok) return; // staff pressed the button at the same moment
        store.recordProof({ fingerprint: verdict.fingerprint, hash }); // before the delivery, so it can never be used twice
        await markInvoicePaid(confirmed.order, ctx);
        const delivery = await deliver(confirmed.order, ctx, { followUp: async () => { throw new Error('no staff here'); } });
        await reply(deliveryMessage(delivery));
        await notify(confirmed.order, ctx, delivery, { proof, read: read.data });
        return;
    }

    if (verdict.ok && overLimit) {
        await reply('استلمت صورتك ✅ المبلغ كبير، فالستاف بيراجعه ويسلمك قريب 🙏');
        await notifyReview(order, ctx, { reasons: [], proof, read: read.data, title: 'مبلغ فوق حد التسليم الأوتوماتيك' });
        return;
    }

    if (verdict.manual) {
        await reply('استلمت صورتك ✅ الستاف بيراجعها ويسلمك قريب 🙏\n(للمرة الجاية: ادفع من زر **Pay Now** وصوّر صفحة الدفع، عشان يتأكد أوتوماتيك).');
        await notifyReview(order, ctx, { reasons: verdict.reasons, proof, read: read.data, title: 'صورة دفع من التطبيق (بدون وقت) — تحتاج مراجعة' });
        return;
    }

    // not accepted
    const suspicious = verdict.reasons.some((r) => SUSPICIOUS.has(r));
    const shown = customerReasons(verdict.reasons);
    await reply([
        'ما قدرت أتحقق من الدفع من هذي الصورة.',
        shown || null,
        'إذا دفعت فعلاً، تأكد إن الصورة كاملة وواضحة وفيها التاريخ والوقت، وارسلها مرة ثانية. أو انتظر الستاف.',
    ].filter(Boolean).join('\n'));
    if (suspicious || attempts >= 3) {
        await notifyReview(order, ctx, {
            reasons: verdict.reasons, proof, read: read.data,
            title: suspicious ? 'صورة دفع مشبوهة' : `فشل التحقق ${attempts} مرات`,
        });
    }
}

function deliveryMessage(delivery) {
    switch (delivery.status) {
        case 'delivered_dm': return `✅ تم التحقق من دفعك! انرسل لك **${delivery.itemName}** في الخاص 📬 (تأكد إن خاصك مفتوح).`;
        case 'delivered_in_ticket': return `✅ تم التحقق من دفعك! **${delivery.itemName}** انرسل لك هنا فوق ⬆️`;
        case 'none': return '✅ تم التحقق من دفعك! الستاف بيسلمك طلبك الحين.';
        default: return '✅ تم التحقق من دفعك! في تأخير بسيط بالتسليم، والستاف بيسلمك يدوي الحين 🙏';
    }
}

// ================= [ /checkproof (test, nothing is delivered) ] =================
async function checkProofCommand(interaction, ctx, { fetchImpl } = {}) {
    const { config } = ctx;
    if (!ctx.readProof) {
        return interaction.reply({ content: '❌ ما فيه مفتاح ذكاء اصطناعي. أضف `GEMINI_API_KEYS` أو `GROQ_API_KEYS` في Variables.', flags: EPHEMERAL });
    }
    const attachment = interaction.options.getAttachment('image', true);
    if (!isImage(attachment)) return interaction.reply({ content: '❌ هذا مو ملف صورة (png / jpg / webp).', flags: EPHEMERAL });
    await interaction.deferReply({ flags: EPHEMERAL });

    let read;
    try {
        const buffer = await download(attachment.url, MAX_IMAGE_BYTES, fetchImpl);
        read = await ctx.readProof(buffer, String(attachment.contentType).split(';')[0]);
    } catch (err) {
        return interaction.editReply(`❌ ما قدرت أقرا الصورة: ${err.message}`);
    }
    const d = read.data;
    const lines = [
        `🤖 قرأتها بـ ${read.provider} (${read.model})`,
        `النوع: **${d.screen_type}** · دفع ناجح: **${d.is_payment_screen && d.status_success ? 'نعم' : 'لا'}** · الثقة: **${d.confidence}**`,
        `المستلم: **${d.receiver}** · المبلغ: **${d.amount}** · الرسوم: **${d.fees}** · المجموع: **${d.total}** · العملة: **${d.currency}**`,
        `التاريخ والوقت: **${d.datetime}** · الموقع: **${d.domain}**`,
    ];
    if (d.tamper_signs.length) lines.push(`⚠️ علامات تعديل: ${d.tamper_signs.join('، ')}`);

    const expected = interaction.options.getNumber('amount');
    if (expected) {
        // time is not judged here (an old screenshot is fine for a test): the clock is set to just after the payment
        const paidAt = parseScreenTime(d.datetime, config.PAYMENT_TZ_OFFSET);
        const probe = verifyProof(d, { amountMinor: Math.round(expected * 100), currency: d.currency || 'AED', createdAt: new Date(0).toISOString() }, config, {
            now: paidAt ? paidAt + 60000 : Date.now(),
        });
        lines.push(probe.ok ? `✅ كل الفحوصات تمر لفاتورة ${expected}` : `❌ ما تمر لفاتورة ${expected}: ${probe.reasons.map((r) => REASONS[r] || r).join('، ')}`);
    }
    return interaction.editReply(lines.join('\n'));
}

// ================= [ /stock ] =================
async function stockCommand(interaction, ctx) {
    const { store } = ctx;
    const sub = interaction.options.getSubcommand();
    const name = interaction.options.getString('item');

    if (sub === 'list') {
        const items = store.listItems();
        const content = items.length
            ? items.map((i) => `• **${i.name}** — ${i.stock} في المخزون — ${priceText(i) || '⚠️ بدون سعر (`/stock price`)'}`).join('\n')
            : 'المخزون فاضي. استخدم `/stock add`.';
        return interaction.reply({ content, flags: EPHEMERAL });
    }

    if (sub === 'price') {
        const amount = interaction.options.getNumber('amount', true);
        const minor = Math.round(amount * 100);
        if (!price.isValidAmount(minor, ctx.config.MAX_AMOUNT)) {
            return interaction.reply({ content: '❌ السعر مو صحيح.', flags: EPHEMERAL });
        }
        const item = store.setPrice(name, minor, 'AED');
        return interaction.reply({
            content: item ? `✅ سعر **${item.name}** الحين **${price.formatMinor(minor)} AED**.` : `❌ ما لقيت غرض اسمه **${name}**. أضفه أول بـ \`/stock add\`.`,
            flags: EPHEMERAL,
        });
    }

    if (sub === 'add') {
        const codes = splitCodes(interaction.options.getString('codes', true));
        if (!name || codes.length === 0) {
            return interaction.reply({ content: '❌ اكتب اسم الغرض ومعاه رابط واحد على الأقل.', flags: EPHEMERAL });
        }
        const { item, added, skipped } = store.addStock(name, codes);
        const dup = skipped ? ` (${skipped} مكرر انتجاهل)` : '';
        const noPrice = item.priceMinor ? '' : '\n⚠️ حط له سعر بـ `/stock price` عشان يطلع زر الشراء للعملاء.';
        return interaction.reply({
            content: `✅ انضاف **${added}** لـ **${item.name}**${dup}. المخزون الحين: **${item.codes.length}**${noPrice}`,
            flags: EPHEMERAL,
        });
    }

    if (sub === 'remove') {
        const existed = store.removeItem(name);
        return interaction.reply({
            content: existed ? `🗑️ انمسح **${name}** مع كل روابطه.` : `❌ ما لقيت غرض اسمه **${name}**.`,
            flags: EPHEMERAL,
        });
    }
    return undefined;
}

async function handleAutocomplete(interaction, ctx) {
    if (!hasStaffRole(interaction.member, ctx.config.REQUIRED_ROLE_ID)) return interaction.respond([]);
    const typed = String(interaction.options.getFocused() || '').toLowerCase();
    const choices = ctx.store.listItems()
        .filter((item) => item.key.includes(typed))
        .slice(0, 25)
        .map((item) => ({ name: `${item.name} (${item.stock})`.slice(0, 100), value: item.name.slice(0, 100) }));
    return interaction.respond(choices);
}

module.exports = {
    handleChannelCreate, handleButton, handleProof, handleAutocomplete, stockCommand, checkProofCommand,
    attachOrder, addConfirmButton, isTicketName, findTicketOwner, CONFIRM_PREFIX, BUY_PREFIX,
};
