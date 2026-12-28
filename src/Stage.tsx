import {ReactElement, useState} from "react";
import {StageBase, StageResponse, InitialData, Message} from "@chub-ai/stages-ts";
import {LoadResponse} from "@chub-ai/stages-ts/dist/types/load";

// ---------- Tuning: edit these to change game balance ----------
const WEAPONS: Record<string, number> = {harmless: 0, improvised: 2, blade: 4, sidearm: 6, rifle: 8, heavy: 10};
const ARMOR: Record<string, number> = {light: 2, armored: 4};
const MAX_IN_PROMPT = 4;
const SESSIONS = 3;      // training sessions needed for +1
const CAP = 4;           // most that training can reach
const COOLDOWN = 5;      // AI replies before the same training counts again
const SPAR_XP = 25;
// Starting money by wealth: [min cash, max cash, min bank, max bank]
const WEALTH: Record<string, number[]> = {
    broke: [0, 10, 0, 100], average: [20, 150, 300, 3000], rich: [200, 1500, 20000, 200000],
};
const TRAINABLE = ["strength", "endurance", "agility", "sparring", "aim"];

type Gear = {n: string, v: number, c: string};
type Fighter = {name: string, lvl: number, xp: number, hp: number, max: number, atk: number, def: number,
    spd: number, lck: number, weapon?: Gear, extra?: Gear[], armor?: Gear | Gear[], foe?: boolean, unrated?: boolean, pow?: number, agi?: number, hidden?: boolean,
    aim?: number, end?: number, cash?: number, bank?: number, wealth?: string, train?: Record<string, number>, last?: Record<string, number>};
type Hit = {label: string, aim: number, mult: number};
type Attack = [string, string, Gear?, Hit?];
type State = {roster: Record<string, Fighter>, player: string, scene: string[], log: string[], pending: Attack[], acted: boolean, turn?: number, notes?: string[], paid?: Record<string, number>, struck?: string[]};
type Chat = any;

// Attack words, grouped by the kind of weapon they need.
const KINDS: [string, RegExp][] = [
    ["unarmed", /\b(punch(es|ed|ing)?|kick(s|ed|ing)?|elbow(s|ed|ing)?|headbutt(s|ed|ing)?|tackl(e|es|ed|ing))\b/i],
    ["ranged", /\b(shoot(s|ing)?|shot|fir(e|es|ed|ing)|blast(s|ed|ing)?|snip(e|es|ed|ing))\b/i],
    ["blade", /\b(stab(s|bed|bing)?|slash(es|ed|ing)?|slic(e|es|ed|ing))\b/i],
    ["thrown", /\b(throw(s|ing)?|threw|toss(es|ed|ing)?|hurl(s|ed|ing)?|lob(s|bed|bing)?)\b/i],
    ["any", /\b(attack(s|ed|ing)?|strik(e|es|ing)|struck|hit(s|ting)?|swing(s|ing)?|swung|lung(e|es|ed|ing)|charg(e|es|ed|ing)|smash(es|ed|ing)?)\b/i],
];
const NOT_REAL = /\b(not|never|if|could|would|might|may|want)\b|n't\b|\?/i;
const DEFEND = /\b(dodge|duck|block|parry|take cover|dive (behind|for)|behind cover|evade|roll away)/i;
const key = (s: string) => s.trim().toLowerCase();
const d = (n: number) => 1 + Math.floor(Math.random() * n);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Body parts: aim raises the roll needed to hit, mult scales damage.
const PARTS: [RegExp, number, number][] = [
    [/^(head|face|jaw|nose|temple|throat|neck|skull|chin|eye)/, 3, 1.5],
    [/^(arm|leg|knee|hand|shoulder|foot|feet|shin|thigh|wrist|elbow|ankle)/, -2, 0.7],
    [/^(chest|stomach|gut|rib|back|torso|side|body|abdomen)/, 0, 1],
];
const PART = /\b(?:the|his|her|their|its|\w+[’']s)\s+(?:(?:left|right|other|upper|lower)\s+)?(head|face|jaw|nose|temple|throat|neck|skull|chin|eyes?|arms?|legs?|knees?|hands?|shoulders?|foot|feet|shins?|thighs?|wrists?|elbows?|ankles?|chest|stomach|gut|ribs?|back|torso|side|body|abdomen)\b/gi;
const UNARMED = /\b(punch(es|ed|ing)?|kick(s|ed|ing)?|elbow(s|ed)|headbutt(s|ed|ing)?)\b/gi;

// One entry per blow in the clause, at most 3.
function blows(clause: string): Hit[] {
    const hits = [...clause.matchAll(PART)].map(m => {
        const label = m[1].toLowerCase(), [, aim, mult] = PARTS.find(x => x[0].test(label))!;
        return {label, aim, mult};
    });
    const times = /\b(three times|thrice)\b/i.test(clause) ? 3 : /\b(twice|two times)\b/i.test(clause) ? 2 : 1;
    const n = Math.min(3, Math.max(hits.length, times, clause.match(UNARMED)?.length ?? 0));
    while (hits.length < n) hits.push(hits[hits.length - 1] ?? {label: "", aim: 0, mult: 1});
    return hits.slice(0, 3);
}

// Strength and agility from physique, -2 to +2. Strength also changes max HP.
function physique(f: Fighter, pow: number, agi: number): Fighter {
    const clamp = (x: number) => Math.max(-2, Math.min(CAP, Math.round(x) || 0));
    const max = f.max + 3 * (clamp(pow) - (f.pow ?? 0));
    return {...f, pow: clamp(pow), agi: clamp(agi), max, hp: Math.max(0, Math.min(max, f.hp + max - f.max))};
}

function gear(n: string, c: string): Gear | undefined {
    c = key(c ?? "");
    const v = WEAPONS[c] ?? ARMOR[c];
    return v === undefined ? undefined : {n: n?.trim() || c, v, c};
}

// Best guess for an object nobody has equipped, so the blow lands this turn.
function improvise(text: string, fallback: string): Gear {
    const c = /\b(knife|blade|sword|machete|dagger|axe|hatchet)\b/i.test(text) ? "blade"
        : /\b(pillow|balloon|paper|sock|sponge|plush)\b/i.test(text) ? "harmless" : "improvised";
    const n = text.split(/\s+(?:as|and|to|at|in|on|into|across|before|while|so)\b/i)[0].trim();
    return {n: n || fallback, v: WEAPONS[c], c};
}

// What each piece covers, judged from its name.
function covers(name: string): string[] {
    const n = name.toLowerCase();
    if (/helmet|helm\b|mask|hood/.test(n)) return ["head"];
    if (/full|whole.body/.test(n)) return ["head", "torso", "arms", "legs"];
    if (/glove|gauntlet|bracer|elbow|arm guard/.test(n)) return ["arms"];
    if (/boot|greave|knee|shin|leg/.test(n)) return ["legs"];
    if (/jacket|coat/.test(n)) return ["torso", "arms"];
    if (/vest|plate|chest/.test(n)) return ["torso"];
    return ["torso", "arms", "legs"];
}
const slot = (part: string) => /^(head|face|jaw|nose|temple|throat|neck|skull|chin|eye)/.test(part) ? "head"
    : /^(arm|hand|shoulder|wrist|elbow)/.test(part) ? "arms" : /^(leg|knee|foot|feet|shin|thigh|ankle)/.test(part) ? "legs" : "torso";
const worn = (f: Fighter): Gear[] => ([] as Gear[]).concat(f.armor ?? []);   // also reads older single-armor saves

function make(name: string, skill = 2): Fighter {
    const s = Math.min(Math.max(Math.floor(skill) || 2, 1), 5);
    return {name: name.trim(), lvl: s, xp: 0, hp: 16 + 8 * s, max: 16 + 8 * s, atk: 3 + 2 * s, def: s, spd: 2 + s, lck: s};
}

export class Stage extends StageBase<any, Chat, State, any> {
    state: State;

    constructor(data: InitialData<any, Chat, State, any>) {
        super(data);
        if (data.messageState?.roster) {
            const saved = structuredClone(data.messageState);
            this.state = saved;
            return;
        }
        const users = Object.values(data.users ?? {});
        const player = users[0]?.name ?? "Player";
        this.state = {roster: {}, player: key(player), scene: [], log: [], pending: [], acted: false};
        [player, ...Object.values(data.characters ?? {}).map(c => c.name)].forEach(n => {
            if (n) this.state.roster[key(n)] = {...make(n), unrated: true};
        });
    }

    find(name: string): string | undefined {
        const q = key(name.replace(/[.!?,]+$/, ""));
        const all = Object.keys(this.state.roster);
        const group = all.filter(k => k === q || k.startsWith(q + " ") || k.startsWith(q.replace(/s$/, "") + " "));
        return all.find(k => k === q) ?? group.find(k => this.state.roster[k].hp > 0) ?? group[0];
    }

    mentioned(text: string): string[] {
        return Object.keys(this.state.roster).filter(k => {
            const names = [k, k.split(" ")[0]].filter(n => n.length > 2 && n !== "the").map(escape);
            return names.length > 0 && new RegExp(`(^|\\W)(${names.join("|")})s?(?=\\W|$)`, "i").test(text);
        });
    }

    strike(a: Fighter, t: Fighter, w?: Gear, cover = 0, hit?: Hit): string {
        const roll = d(20), aim = hit?.aim ?? 0, where = hit?.label ? ` in the ${hit.label}` : "";
        const crit = roll >= 20 - Math.floor(a.lck / 5);
        const reach = roll + a.spd / 2 + (a.agi ?? 0) + (w && ["sidearm", "rifle", "heavy"].includes(w.c) ? a.aim ?? 0 : 0), need = 7 + cover + aim + t.spd / 2 + (t.agi ?? 0);
        if (!crit && (roll === 1 || reach < need)) return `${a.name} misses ${t.name}${hit?.label ? `'s ${hit.label}` : ""}.`;
        const muscle = w && ["sidearm", "rifle", "heavy"].includes(w.c) ? 0 : 2 * (a.pow ?? 0);
        let dmg = w?.c === "harmless" ? 1 : Math.max(1, Math.round(
            (a.atk + muscle + (w?.v ?? 0) + d(6) - t.def - Math.max(0, ...worn(t).filter(g => covers(g.n).includes(slot(hit?.label ?? ""))).map(g => g.v))) * (hit?.mult ?? 1)));
        if (crit && w?.c !== "harmless") dmg *= 2;
        const floor = !a.foe && !t.foe ? 1 : 0;   // friendly bouts stop before a knockout
        t.hp = Math.max(floor, t.hp - dmg);
        (this.state.struck ??= []).push(key(t.name));
        let out = `${a.name} ${crit ? "CRITS" : "hits"} ${t.name}${where} for ${dmg} with ${w?.n ?? "bare hands"}` +
            (t.hp ? (t.hidden ? "." : ` (${t.hp}/${t.max} HP left).`) : `; ${t.name} is defeated.`);
        if (!t.hp) { t.hidden = false; out += this.reward(a, t); }
        return out;
    }

    reward(a: Fighter, t: Fighter): string {
        return this.gain(a, t.lvl * 25);
    }

    gain(a: Fighter, xp: number): string {
        a.xp += xp;
        let ups = 0;
        while (a.xp >= a.lvl * 50 && a.lvl < 99) {
            a.xp -= a.lvl * 50;
            a.lvl++; a.max += 8; a.atk += 2; a.def += 1; a.spd += 1; a.lck += 1; a.hp = a.max; ups++;
        }
        return ups ? ` ${a.name} reaches level ${a.lvl}.` : "";
    }

    purse(k: string): Fighter {
        const f = this.state.roster[k];
        if (f.cash === undefined) {
            const [a, b, c, e] = WEALTH[f.wealth ?? "average"] ?? WEALTH.average;
            const me = k === this.state.player && !f.wealth;
            f.cash = me ? 80 : a + d(b - a + 1) - 1;
            f.bank = me ? 1500 : c + d(e - c + 1) - 1;
        }
        return f;
    }

    record(line: string) {
        this.state.log = [line, ...this.state.log].slice(0, 12);
        (this.state.notes ??= []).push(line);
    }

    // Purchases and income. "from" or "to" is undefined for a shop, employer and so on.
    pay(from: string | undefined, to: string | undefined, amount: number, reason: string) {
        const cents = Math.round(amount * 100) / 100;
        if (!(cents > 0) || (!from && !to)) return;
        const f = from ? this.purse(from) : undefined, t = to ? this.purse(to) : undefined;
        if (f) {
            if (f.cash! + f.bank! < cents) return this.record(`${f.name} can't afford ${reason} ($${cents.toFixed(2)}).`);
            const fromCash = Math.min(f.cash!, cents);   // cash first, then card
            f.cash = Math.round((f.cash! - fromCash) * 100) / 100;
            f.bank = Math.round((f.bank! - (cents - fromCash)) * 100) / 100;
        }
        if (t) t.cash = Math.round((t.cash! + cents) * 100) / 100;
        this.record(f ? `${f.name} pays $${cents.toFixed(2)} for ${reason}.` : `${t!.name} receives $${cents.toFixed(2)} (${reason}).`);
    }

    // A robbery only takes the cash the victim is carrying.
    rob(thief: string, victim: string) {
        if (thief === victim) return;
        const t = this.purse(thief), v = this.purse(victim), taken = v.cash!;
        t.cash = Math.round((t.cash! + taken) * 100) / 100;
        v.cash = 0;
        this.record(taken ? `${t.name} takes $${taken.toFixed(2)} cash from ${v.name}.` : `${v.name} has no cash to take.`);
    }

    // Records one session per attribute. Progress lives in message state, so it carries across messages.
    train(k: string, attrs: string[], activity: string, manual = false) {
        const f = this.state.roster[k], turn = this.state.turn ?? 0, notes: string[] = [];
        f.train ??= {};
        f.last ??= {};
        for (const attr of attrs.filter(x => TRAINABLE.includes(x)).slice(0, 2)) {
            if (!manual && f.last[attr] !== undefined && turn - f.last[attr] < COOLDOWN) continue;
            f.last[attr] = turn;
            let note = "";
            if (attr === "sparring") note = ` +${SPAR_XP} XP.${this.gain(f, SPAR_XP)}`;
            const stat = attr === "sparring" ? "agility" : attr;
            const now = stat === "strength" ? f.pow ?? 0 : stat === "agility" ? f.agi ?? 0 : stat === "aim" ? f.aim ?? 0 : f.end ?? 0;
            if (now >= CAP) note += ` ${stat} is maxed.`;
            else {
                const done = (f.train[stat] ?? 0) + 1;
                f.train[stat] = done % SESSIONS;
                if (done < SESSIONS) note += ` ${stat} ${done}/${SESSIONS}.`;
                else {
                    if (stat === "strength") Object.assign(f, physique(f, now + 1, f.agi ?? 0));
                    else if (stat === "agility") f.agi = now + 1;
                    else if (stat === "aim") f.aim = now + 1;
                    else { f.end = now + 1; f.max += 4; f.hp += 4; }
                    note += ` ${stat} goes up!`;
                }
            }
            notes.push(note);
        }
        if (notes.length) this.state.log = [`${f.name} trains (${activity || "practice"}):${notes.join("")}`,
            ...this.state.log].slice(0, 12);
    }

    // Renames the player's block. If that name already has a block, the two are merged.
    become(name: string) {
        name = (name ?? "").trim();
        const k = key(name), old = this.state.player, r = this.state.roster;
        if (!k || k === old || /^(you|player|user)$/.test(k)) return;
        const full = r[k] ? k : Object.keys(r).find(x => x.startsWith(k + " ") && !/\d$/.test(x)) ?? k;
        const me = r[old], other = r[full];
        r[k] = !other ? {...me, name} : {...other, weapon: other.weapon ?? me.weapon, armor: other.armor ?? me.armor,
            cash: me.cash ?? other.cash, bank: me.bank ?? other.bank};
        r[k] = {...r[k], foe: false, hidden: false};
        delete r[old];
        if (full !== k) { r[k] = {...r[k], name}; delete r[full]; }
        const swap = (x: string) => x === old ? k : x;
        this.state.player = k;
        this.state.scene = [...new Set(this.state.scene.map(swap))];
        this.state.pending = this.state.pending.map(([a, t, w, h]): Attack => [swap(a), swap(t), w, h]).filter(([a, t]) => a !== t);
    }

    // Swaps a description such as "Young Man" for the character's real name.
    rename(from: string, to: string) {
        const a = key(from ?? ""), b = key(to ?? ""), r = this.state.roster;
        if (!b || !r[a] || r[b] || a === this.state.player) return;
        r[b] = {...r[a], name: to.trim()};
        delete r[a];
        const swap = (x: string) => x === a ? b : x;
        this.state.scene = this.state.scene.map(swap);
        this.state.pending = this.state.pending.map(([x, y, w, h]): Attack => [swap(x), swap(y), w, h]);
    }

    // Adds one character or a numbered group. Also rates a card character or player once.
    spawn(name: string, skill: number, foe: boolean, count: number, pow = 0, agi = 0): string[] {
        name = name.trim();
        if (/^(you|player|user)$/i.test(name) || (key(name).startsWith(this.state.player + " ") && !/\d$/.test(name)))
            name = this.state.roster[this.state.player].name;
        if (key(name) === this.state.player) foe = false;
        const base = key(name).replace(/\s+\d+$/, "");
        const id = this.state.roster[key(name)] ? key(name) : this.state.roster[base] ? base : undefined;
        if (id) {
            const old = this.state.roster[id];
            if (old.unrated) {
                const rated = physique({...old, ...make(old.name, skill), pow: 0, foe, unrated: false}, pow, agi);
                // Rating sets their stats but keeps damage already taken.
                rated.hp = old.hp ? Math.max(1, rated.max - (old.max - old.hp)) : 0;
                this.state.roster[id] = rated;
            }
            return [id];
        }
        // A group that is still standing is not added a second time.
        const standing = Object.keys(this.state.roster).filter(k =>
            k.replace(/\s+\d+$/, "") === base && this.state.roster[k].hp);
        if (standing.length) return standing;
        const out: string[] = [];
        for (let i = 1; out.length < Math.min(Math.max(count || 1, 1), 8); i++) {
            const n = count <= 1 && i === 1 ? name : `${name} ${i}`;
            if (this.state.roster[key(n)]) continue;
            this.state.roster[key(n)] = physique({...make(n, skill), foe}, pow, agi);
            out.push(key(n));
        }
        return out;
    }

    equip(k: string, g: Gear) {
        const f = this.state.roster[k];
        if (ARMOR[g.c] !== undefined) {
            // A new piece replaces only what covers the same area.
            f.armor = [...worn(f).filter(x => !covers(x.n).some(c => covers(g.n).includes(c))), g];
            return;
        }
        // The newest weapon is in hand; up to two others stay carried.
        f.extra = [f.weapon, ...(f.extra ?? [])].filter((x): x is Gear => !!x && key(x.n) !== key(g.n)).slice(0, 2);
        f.weapon = g;
    }

    // Removes one carried weapon or the armor. With no name, the weapon in hand goes.
    unequip(k: string, item = "") {
        const f = this.state.roster[k], word = key(item).split(" ").pop()!;
        const is = (g?: Gear) => !!g && !!word && key(g.n).split(" ").pop() === word;
        if (worn(f).some(is)) { f.armor = worn(f).filter(g => !is(g)); return; }
        if (f.extra?.some(is)) f.extra = f.extra.filter(g => !is(g));
        else f.weapon = f.extra?.shift();
    }

    // Equips a weapon the player picks up or draws in their own narration.
    pickUp(text: string, thrown = false) {
        const me = this.state.roster[this.state.player];
        const mine = new RegExp(`(^|[^\\w])(I|${escape(me.name.split(" ")[0])})(?![\\w’'])`, "i");
        const take = /\b(?:pick(?:s|ed|ing)? up|grab(?:s|bed|bing)?|draw(?:s|ing)?|drew|pull(?:s|ed|ing)? out)\s+(?:a|an|the|my|her|his|their)\s+((?:[\w-]+ ){0,2}?(pipe|bat|crowbar|wrench|hammer|chain|bottle|brick|rock|stick|plank|shovel|knife|dagger|sword|machete|axe|hatchet|pistol|handgun|revolver|gun|rifle|shotgun))\b/i;
        for (const line of text.replace(/["“][^"”]*["”]/g, " ").split(/(?<=[.!?\n])/)) {
            if (NOT_REAL.test(line)) continue;
            const held = [me.weapon, ...(me.extra ?? []), ...worn(me)].filter((x): x is Gear => !!x);
            const object = `(?:(?:the|a|an|my|her|his|their) (?:[\\w-]+ ){0,2}?(?:${held.map(g => escape(g.n.split(" ").pop()!) + "|").join("")}weapon)\\b|it\\b)`;
            const verbs = thrown ? "(?:throw(?:s|ing)?|threw|toss(?:es|ed|ing)?|hurl(?:s|ed|ing)?)"
                : "(?:drop(?:s|ped|ping)?|discard(?:s|ed|ing)?|let(?:s|ting)? go of|take(?:s)? off|took off|taking off|remove(?:s|d)?|(?:put|set)(?:s|ting)? down|(?:throw(?:s|ing)?|threw|toss(?:es|ed|ing)?) (?:down|aside|away))";
            const lose = held.length > 0 && line.match(new RegExp(`\\b(?:${verbs} ${object}|(?:drop|put|set|toss|throw)(?:s|ed|ting|ping)? ${object} (?:down|aside|away))`, "i"));
            if (lose && mine.test(line.slice(0, lose.index))) this.unequip(this.state.player, lose[0].replace(/\s+(down|aside|away)$/i, ""));
            if (thrown) continue;
            const on = line.match(/\b(?:put(?:s|ting)? on|strap(?:s|ped|ping)? on|don(?:s|ned|ning)|wear(?:s|ing))\b/i);
            if (on && mine.test(line.slice(0, on.index)))
                for (const x of line.slice(on.index).matchAll(/\b(?:a|an|the|my|her|his|their|some)\s+((?:[\w-]+ ){0,2}?(vest|armor|armour|helmet|mask|jacket|coat|gloves|gauntlets|bracers|pads|boots|greaves))\b/gi))
                    this.equip(this.state.player, gear(x[1], /helmet|mask|jacket|coat|gloves|boots/i.test(x[2]) ? "light" : "armored")!);
            const m = line.match(take);
            if (!m || !mine.test(line.slice(0, m.index)) || (lose && m.index! < lose.index!)) {
                if (m && lose && mine.test(line.slice(0, m.index)) && m.index! < lose.index!) this.unequip(this.state.player, lose[0].replace(/\s+(down|aside|away)$/i, ""));
                continue;
            }
            if (/\b(man|woman|guy|he|she|they|him|them)\s+$/i.test(line.slice(0, m.index))) continue;
            const noun = m[2].toLowerCase();
            const type = /knife|dagger|sword|machete|axe|hatchet/.test(noun) ? "blade"
                : /rifle|shotgun/.test(noun) ? "rifle" : /pistol|handgun|revolver|gun/.test(noun) ? "sidearm" : "improvised";
            this.equip(this.state.player, gear(m[1], type)!);
        }
    }

    // The block for "a younger man": that label, else the only other person here, else a new one.
    described(desc: string): string {
        const r = this.state.roster, label = key(desc).replace(/\b(young|old)er\b/, "$1");
        const others = this.state.scene.filter(k => k !== this.state.player && r[k]?.hp);
        if (r[label]) return label;
        if (others.length === 1) return others[0];
        r[label] = {...make(label.replace(/\b\w/g, c => c.toUpperCase())), unrated: true};
        return label;
    }

    // share is the part of max HP lost; 1 is fatal. Anyone already damaged this turn is skipped.
    wound(k: string, share: number): boolean {
        const f = this.state.roster[k];
        if (!f?.hp || this.state.struck?.includes(k)) return false;
        f.hp = share === 1 ? 0 : Math.max(1, f.hp - Math.round(f.max * share));
        (this.state.struck ??= []).push(k);
        this.state.log = [`${f.name} is wounded: ${f.hp}/${f.max} HP left.`, ...this.state.log].slice(0, 12);
        return true;
    }

    // A gunshot wound in the narration with no attacker, on a described or named person.
    shotWounds(text: string) {
        const who = "(?:the|a|an) ((?:[a-z-]+ ){0,2}?(?:man|woman|guy|girl|boy|stranger|guard))";
        for (const line of text.replace(/["“][^"”]*["”]/g, " ").split(/(?<=[.!?\n])/)) {
            if (NOT_REAL.test(line)) continue;
            const m = line.match(new RegExp(`\\b(?:(?:bullet|red) (?:hole|wound)|gunshot wound)\\b[^.]*?\\b(?:in|on|of)\\b[^.]*?\\b${who}\\b`, "i"))
                ?? line.match(new RegExp(`\\b${who} (?:(?:is|was|gets|got) shot|takes a bullet)`, "i"));
            if (!m) continue;
            const k = this.described(m[1]);
            this.wound(k, /\b(head|neck|throat|torso|chest|stomach|gut)\b/i.test(line) ? 0.8 : 0.5);
            if (!this.state.scene.includes(k)) this.state.scene.push(k);
        }
    }

    // The player's attack in this prose. "later" means the AI must classify the object first.
    detect(text: string): {target: string, weapon?: Gear, hits?: Hit[]} | "later" | undefined {
        const r = this.state.roster, me = r[this.state.player];
        const subject = new RegExp(`^\\s*(\\*|I\\b|${escape(me.name.split(" ")[0])}\\b)|\\bI\\b`, "i");
        for (const clause of text.replace(/["“][^"”]*["”]/g, " ").split(/(?<=[.!?\n])|(?=\*)/)) {
            const found = KINDS.map(([kind, re]) => ({kind, at: clause.search(re)}))
                .filter(x => x.at >= 0).sort((a, b) => a.at - b.at);
            if (!found.length || NOT_REAL.test(clause) || !subject.test(clause)) continue;
            const after = clause.slice(found[0].at);
            let target = this.mentioned(after).find(k => k !== this.state.player && r[k].hp);
            // "the young man": that block, else the only other person here, else a new block. Never a guess.
            const desc = after.match(/\b(?:the|a|an|this|that) ((?:[a-z-]+ ){0,2}?(?:man|woman|guy|girl|boy|stranger|guard))\b/i)?.[1];
            if (!target && desc) {
                target = this.described(desc);
                if (!r[target].hp) continue;
            }
            if (!target && /\b(him|her|them|it|one|guy|man|woman|closest|nearest|enemy|attacker)/i.test(after))
                target = this.state.scene.find(k => r[k]?.foe && r[k].hp);
            if (!target && /\b(him|her|them)\b/i.test(after))
                target = this.state.scene.find(k => k !== this.state.player && r[k]?.hp);
            if (!target) continue;
            const kinds = found.map(x => x.kind), hits = blows(clause);
            const carried = [me.weapon, ...(me.extra ?? [])].filter((x): x is Gear => !!x);
            const isGun = (g: Gear) => ["sidearm", "rifle", "heavy"].includes(g.c);
            const w = carried.find(g => new RegExp(`\\b${escape(key(g.n).split(" ").pop()!)}\\b`, "i").test(clause))
                ?? (kinds.includes("ranged") ? carried.find(isGun)
                    : (kinds.includes("blade") ? carried.find(g => g.c === "blade") : undefined) ?? carried.find(g => !isGun(g)))
                ?? me.weapon;
            if (kinds.includes("unarmed")) return {target, hits};
            const gun = !!w && ["sidearm", "rifle", "heavy"].includes(w.c);
            if (kinds.includes("thrown")) return {target, weapon: improvise(after.replace(/^\w+\s+(?:(?:a|an|the|my|his|her)\s+)?/, ""), "a thrown object"), hits};
            const using = after.match(/\bwith (?:a|an|the|my|his|her) ([\w -]+)/i)?.[1]
                ?? after.match(/^(?:swing(?:s|ing)?|swung) (?:a|an|the|my|his|her) (?!fist|hand|arm|leg|foot)([\w -]+)/i)?.[1];
            if (using) {
                if (/\b(fist|hand|foot|knee)/i.test(using)) return {target, hits};
                if (w && key(using).includes(key(w.n).split(" ").pop()!)) return {target, weapon: w, hits};
                return kinds.includes("ranged") ? "later" : {target, weapon: improvise(using, "an object"), hits};
            }
            if (kinds.includes("ranged")) return gun ? {target, weapon: w, hits} : "later";
            if (kinds.includes("blade")) return {target, weapon: w?.c === "blade" ? w : {n: "a blade", v: WEAPONS.blade, c: "blade"}, hits};
            return {target, weapon: w, hits};
        }
    }

    fight(text: string, results: string[], involved: Set<string>) {
        const {roster, player, pending} = this.state;
        const struck = results.length ? [...involved].filter(k => k !== player) : [];
        const mine = results.length ? undefined : this.detect(text);
        if (mine && mine !== "later" && roster[player].hp) {
            involved.add(player).add(mine.target);
            const t = roster[mine.target];
            // Each follow-up blow is a little harder to land.
            (mine.hits ?? []).forEach((h, i) => {
                if (t.hp) results.push(this.strike(roster[player], t, mine.weapon, 2 * i, h));
            });
            struck.push(mine.target);
        }
        const attacks: Attack[] = [...pending];
        struck.forEach(k => {
            if (roster[k]?.foe && !attacks.some(a => a[0] === k)) attacks.push([k, player, roster[k].weapon]);
        });
        for (const [ak, tk, w, part] of attacks) {
            const a = roster[ak], t = roster[tk];
            if (!a?.hp || !t?.hp) continue;
            involved.add(ak).add(tk);
            results.push(this.strike(a, t, w, tk === player && DEFEND.test(text) ? 4 : 0, part));
        }
        this.state.pending = [];
        this.state.acted = results.some(x => x.startsWith(roster[player].name + " "));
    }

    command(cmd: string, rest: string, speaker: string, results: string[], involved: Set<string>): string {
        const need = (n: string) => {
            const k = this.find(n ?? "");
            if (!k) throw new Error(`No character called "${n}". Add them with !add.`);
            return k;
        };
        const args = rest.split(",").map(x => x.trim());
        if (cmd === "atk") {
            const [x, y] = rest.split(">").map(v => v.trim());
            const ak = need(y ? x : speaker), tk = need(y ?? x);
            const a = this.state.roster[ak], t = this.state.roster[tk];
            if (!a.hp || !t.hp) throw new Error(`${!a.hp ? a.name : t.name} is already down.`);
            involved.add(ak).add(tk);
            results.push(this.strike(a, t, a.weapon));
            return `*${a.name} attacks ${t.name}.*`;
        }
        if (cmd === "me") this.become(args[0]);
        else if (cmd === "add") this.spawn(args[0], Number(args[1]), key(args[2] ?? "") === "foe", 1);
        else if (cmd === "remove") delete this.state.roster[need(args[0])];
        else if (cmd === "rest") Object.values(this.state.roster).forEach(f => f.hp = f.max);
        else if (cmd === "skill") {
            const k = need(args[0]), f = this.state.roster[k];
            this.state.roster[k] = physique({...f, ...make(f.name, Number(args[1])), pow: 0}, f.pow ?? 0, f.agi ?? 0);
            this.state.roster[k].max += 4 * (f.end ?? 0);
            this.state.roster[k].hp += 4 * (f.end ?? 0);
        } else if (cmd === "hide" || cmd === "reveal") {
            this.state.roster[need(args[0])].hidden = cmd === "hide";
        } else if (cmd === "money") {
            const f = this.purse(need(args[0]));
            if (!args[1] || !(Number(args[1]) >= 0) || (args[2] && !(Number(args[2]) >= 0)))
                throw new Error("Use: !money Name, cash, bank");
            f.cash = Number(args[1]);
            if (args[2]) f.bank = Number(args[2]);
        } else if (cmd === "train") {
            const attr = key(args[1] ?? "");
            if (!TRAINABLE.includes(attr)) throw new Error(`Use: !train Name, ${TRAINABLE.join("/")}`);
            this.train(need(args[0]), [attr], args[2], true);
        } else if (cmd === "foe" || cmd === "ally") {
            this.state.roster[need(args[0])].foe = cmd === "foe";
        } else if (cmd === "build") {
            const k = need(args[0]);
            this.state.roster[k] = physique(this.state.roster[k], Number(args[1]), Number(args[2]));
        } else if (cmd === "equip") {
            const g = gear(args[1], args[2]);
            if (!args[1] || !g) throw new Error(`Use: !equip Name, item, ${Object.keys({...WEAPONS, ...ARMOR}).join("/")}`);
            this.equip(need(args[0]), g);
        } else if (cmd === "set") {
            const f = this.state.roster[need(args[0])];
            const st = key(args[1] ?? "") as "hp" | "max" | "atk" | "def" | "spd" | "lck";
            if (!["hp", "max", "atk", "def", "spd", "lck"].includes(st) || !args[2] || !Number.isFinite(Number(args[2])))
                throw new Error("Use: !set Name, hp|max|atk|def|spd|lck, number");
            f[st] = Number(args[2]);
            f.hp = Math.min(f.hp, f.max);
        }
        return "";
    }

    async load(): Promise<Partial<LoadResponse<any, Chat, State>>> {
        return {success: true, error: null, messageState: this.state};
    }

    async setState(state: State): Promise<void> {
        if (state?.roster) this.state = structuredClone(state);
    }

    async beforePrompt(msg: Message): Promise<Partial<StageResponse<Chat, State>>> {
        const results: string[] = [], involved = new Set<string>(), errors: string[] = [];
        let used = false;
        this.state.struck = [];
        const text = msg.content.replace(/^[ \t]*!(me|atk|add|remove|rest|equip|set|skill|build|hide|reveal|train|foe|ally|money)\b[ \t]*(.*)$/gim, (line, cmd, rest) => {
            try {
                const out = this.command(cmd.toLowerCase(), rest.trim(), this.state.player, results, involved);
                used = true;
                return out;
            } catch (e: any) {
                errors.push(e.message);
                return line;
            }
        }).trim();
        // Catch the common ways of introducing a character, before any attack is worked out.
        const intro = text.match(/\b(?:[Mm]y name is|[Mm]y name[’']s|[Mm]y character is|[Pp]laying as|I play(?: as)?)\s+([A-Z][\w’'-]+(?: [A-Z][\w’'-]+)?)/);
        // Or a story opening such as "Maya looked at..." or "*Maya quietly sits...".
        const opens = text.match(/^[*\s]*([A-Z][a-z’'-]+(?: [A-Z][a-z’'-]+)?) (?:[a-z]+ly )?(?:[a-z]+(?:ed|s)|sat|stood|woke|ran|took|bent|knelt|came|went|got|saw)\b/);
        const lead = opens && !/^(the|a|an|i|he|she|they|it|you|we|his|her|their|this|that|there|as|after|before|when|while|then)\b/i.test(opens[1])
            && !this.state.roster[key(opens[1])] ? opens : null;
        const named = intro ?? lead;
        if (named && /^(user|player)$/.test(this.state.player)) this.become(named[1]);
        this.pickUp(text);
        this.fight(text, results, involved);
        this.shotWounds(text);
        this.pickUp(text, true);   // a thrown weapon leaves your hand after it lands

        // Only characters in this scene cost tokens. Everyone else stays in storage.
        const present = [...new Set([...involved, ...this.mentioned(text), ...this.state.scene, this.state.player])]
            .filter(k => this.state.roster[k]).sort((a, b) => Number(!this.state.roster[a].hp) - Number(!this.state.roster[b].hp))
            .slice(0, MAX_IN_PROMPT);
        const sheet = present.map(k => {
            const f = this.state.roster[k];
            return `${f.name} L${f.lvl} HP${f.hp}/${f.max} A${f.atk + (f.weapon?.v ?? 0)} D${f.def}` +
                (f.weapon ? ` ${f.weapon.n}` : "") + (f.extra?.length ? ` also ${f.extra.map(g => g.n).join(", ")}` : "") + (worn(f).length ? ` wearing ${worn(f).map(g => g.n).join(", ")}` : "") + (f.unrated ? " unrated" : "") + (f.hidden ? " (abilities secret, don't reveal)" : "") + (f.hp ? "" : " DOWN") +
                (k === this.state.player && /\$\d|\b(money|cash|bank|pay|pays|paid|buy|buys|bought|price|cost|costs|afford|sell|sells|sold|wallet|dollars?|rob|steal)\b/i.test(text) ? ` cash $${this.purse(k).cash} bank $${f.bank}` : "");
        }).join("; ");
        const notes = (this.state.notes ?? []).join(" ");
        this.state.notes = [];
        if (results.length) this.state.log = [...results, ...this.state.log].slice(0, 12);

        return {
            stageDirections: `[Stats: ${sheet}.` +
                (results.length ? ` Resolved, narrate exactly, without numbers: ${results.join(" ")}` : "") +
                (present.some(k => /(man|woman|guy|girl|boy|stranger|guard)( \d+)?$/.test(k)) ? ` Real name of a described person known: <<rename|label|name>>.` : "") +
                ` After your reply add any tags that apply.` +
                (/^(user|player)$/.test(this.state.player) ? ` The player's character is unnamed; once their name is known, tag <<me|Name>> (use this instead of <<new>> for them).` : "") +
                ` New or unrated character only, never one already rated in Stats (everyone in the scene; use their real name if the narrator knows it, even if other characters do not, else a short label like Young Man): <<new|Name|skill 1-5|foe or ally|count (1 for a named person)|strength -2..2|agility -2..2|hidden or open|broke, average or rich>> (hidden if their real ability is a mystery or looks deceive), judging strength and agility from their description (height, build, age, injuries; 0 is average).` +
                ` Item picked up or worn: <<gear|Name|item|type>>. Wound in the story not resolved above: <<hurt|Name|light,serious,critical or dead>>. Weapon dropped, thrown, broken or taken away: <<drop|Name|item>>. Attack not resolved above, by anyone including ${this.state.roster[this.state.player]?.name}:` +
                ` <<atk|attacker or group|target|type|item|body part aimed at>>, and stop before it lands. Finished exercise, practice or sport: <<train|Name, Name|strength,endurance,agility,sparring,aim|activity>>, listing the one or two it mainly builds, once per session.` +
                ` Money changing hands: <<pay|payer|payee|amount|what for>> with realistic prices, using "world" for shops and employers.` +
                ` Robbery or looting: <<rob|thief|victim>>, without stating how much; the game decides.` +
                (notes ? ` Money update, narrate consistently: ${notes}` : "") +
                ` Weapon types: ${Object.keys(WEAPONS).join("/")}; armor types: ${Object.keys(ARMOR).join("/")}.]`,
            messageState: structuredClone(this.state),
            modifiedMessage: used ? (text || "*A moment passes.*") : null,
            error: errors[0] ?? null,
        };
    }

    async afterResponse(msg: Message): Promise<Partial<StageResponse<Chat, State>>> {
        this.state.turn = (this.state.turn ?? 0) + 1;
        const introduced: string[] = [], attacks: Attack[] = [];
        const parts = (b: string) => b.split("|").map(x => x.trim());
        const who = (n: string) => /^(you|player|user)$/i.test(n) || key(n).startsWith(this.state.player + " ") ? this.state.player : this.find(n);
        // Order matters: characters, then gear, then attacks.
        const unnamed = /^(user|player)$/.test(this.state.player);
        let text = msg.content.replace(/<<me\|([^<>]+)>>/gi, (_, n) => {
            if (unnamed) this.become(n);
            return "";
        }).replace(/<<rename\|([^<>]+)>>/gi, (_, b) => {
            const [from, to] = parts(b);
            this.rename(from, to);
            return "";
        }).replace(/<<new\|([^<>]+)>>/gi, (_, b) => {
            const [name, skill, side, count, pow, agi, secret, wealth] = parts(b);
            if (name) introduced.push(...this.spawn(name, parseInt(skill, 10), key(side ?? "") === "foe", parseInt(count, 10) || 1, Number(pow), Number(agi)));
            introduced.forEach(k => {
                const f = this.state.roster[k];
                if (WEALTH[key(wealth ?? "")] && f.cash === undefined) f.wealth = key(wealth);
            });
            if (key(secret ?? "") === "hidden") introduced.forEach(k => {
                if (k === key(name) || k.startsWith(key(name) + " ")) this.state.roster[k].hidden = k !== this.state.player;
            });
            return "";
        }).replace(/<<gear\|([^<>]+)>>/gi, (_, b) => {
            const [name, item, type] = parts(b), k = who(name), g = gear(item, type);
            if (k && g) this.equip(k, g);
            return "";
        }).replace(/<<drop\|([^<>]+)>>/gi, (_, b) => {
            const k = who(parts(b)[0]);
            if (k) this.unequip(k, parts(b)[1]);
            return "";
        }).replace(/<<hurt\|([^<>]+)>>/gi, (_, b) => {
            const [name, level] = parts(b);
            const share = ({light: 0.2, serious: 0.5, critical: 0.8, dead: 1} as Record<string, number>)[key(level ?? "")];
            if (!share || !name) return "";
            const k = who(name) ?? this.spawn(name, 2, false, 1)[0];
            if (this.wound(k, share) && !introduced.includes(k)) introduced.push(k);
            return "";
        }).replace(/<<train\|([^<>]+)>>/gi, (_, b) => {
            const [names, attrs, activity] = parts(b);
            (names ?? "").split(",").forEach(n => {
                const k = who(n.trim());
                if (k) this.train(k, (attrs ?? "").toLowerCase().split(",").map(x => x.trim()), activity);
            });
            return "";
        }).replace(/<<pay\|([^<>]+)>>/gi, (_, b) => {
            const [from, to, amount, reason] = parts(b);
            const a = who(from ?? ""), z = who(to ?? "");
            const id = key(`${from}|${to}|${reason}`), turn = this.state.turn!;
            const paid = (this.state.paid ??= {});
            if (paid[id] === undefined || turn - paid[id] > 2) {   // ignore an immediate repeat of the same tag
                paid[id] = turn;
                this.pay(a, z, Number((amount ?? "").replace(/[$,]/g, "")), reason || "a purchase");
            }
            return "";
        }).replace(/<<rob\|([^<>]+)>>/gi, (_, b) => {
            const [thief, victim] = parts(b), a = who(thief ?? ""), z = who(victim ?? "");
            if (a && z) this.rob(a, z);
            return "";
        }).replace(/<<atk\|([^<>]+)>>/gi, (_, b) => {
            const [from, to, type, item, part] = parts(b), tk = who(to ?? "");
            const q = key(from).replace(/s$/, ""), one = who(from);
            const all = Object.keys(this.state.roster);
            const group = all.includes(key(from)) ? [key(from)] : all.filter(k => k.startsWith(q + " "));
            (group.length ? group : one ? [one] : []).forEach(k => {
                const f = this.state.roster[k];
                if (!tk || !f.hp || (k === this.state.player && this.state.acted)) return;
                const g = gear(item, type);
                if (g && !f.weapon && k !== this.state.player && WEAPONS[g.c] !== undefined) f.weapon = g;
                attacks.push([k, tk, g ?? f.weapon, part ? blows(`the ${part}`)[0] : undefined]);
            });
            return "";
        });
        const clean = text.trim();
        this.state.pending = attacks;
        this.state.scene = [...new Set([...attacks.flatMap(a => [a[0], a[1]]), ...introduced, ...this.mentioned(clean),
            ...this.state.scene.filter(k => this.state.roster[k]?.foe && this.state.roster[k].hp)])];
        return {messageState: structuredClone(this.state), modifiedMessage: clean !== msg.content.trim() ? clean : null};
    }

    render(): ReactElement {
        return <Sheet state={this.state}/>;
    }
}

// Totals as used in a fight, with the parts that make them up.
function attackText(f: Fighter): string {
    const w = f.weapon, gun = !!w && ["sidearm", "rifle", "heavy"].includes(w.c), muscle = gun ? 0 : 2 * (f.pow ?? 0);
    const adds = (muscle ? ` ${muscle > 0 ? "+" : "-"} ${Math.abs(muscle)} strength` : "") + (w?.v ? ` + ${w.v} ${w.n}` : "");
    return adds ? `${f.atk + muscle + (w?.v ?? 0)} (${f.atk}${adds})` : `${f.atk}`;
}

function defenceText(f: Fighter): string {
    const areas = ["head", "torso", "arms", "legs"].map(area => {
        const best = worn(f).filter(g => covers(g.n).includes(area)).sort((a, b) => b.v - a.v)[0];
        return best ? `${area} ${f.def + best.v} (${f.def} + ${best.v} ${best.n})` : "";
    }).filter(Boolean);
    return areas.length ? `${areas.join(", ")}; elsewhere ${f.def}` : `${f.def}`;
}

function Sheet({state}: {state: State}) {
    const [q, setQ] = useState("");
    const here = (k: string) => k === state.player || state.scene.includes(k);
    const list = Object.entries(state.roster)
        .filter(([k]) => k.includes(key(q)))
        .sort(([a], [b]) => Number(here(b)) - Number(here(a)));
    return <main>
        <input aria-label="Find a character" placeholder={`Find among ${Object.keys(state.roster).length} characters`}
               value={q} onChange={e => setQ(e.target.value)}/>
        {list.map(([k, f]) => <section key={k} className={here(k) ? "here" : ""}>
            <header><h2>{f.name}</h2><span>{k === state.player ? "You" : f.foe ? "Hostile" : "Neutral or ally"}
                {f.hidden ? "" : `, level ${f.lvl}`}</span></header>
            {f.hidden ? <p>Abilities unknown</p> : <>
                <div className="bar" title="HP"><i style={{width: `${Math.max(0, Math.min(100, 100 * f.hp / f.max))}%`}}/>
                    <b>{f.hp ? `${f.hp} / ${f.max} HP` : "Down"}</b></div>
                <p>Attack: <b>{attackText(f)}</b></p>
                <p>Defence: <b>{defenceText(f)}</b></p>
                <dl>{([["Speed", f.spd], ["Luck", f.lck],
                    ["Strength", f.pow ?? 0], ["Agility", f.agi ?? 0], ["Gun accuracy", f.aim ?? 0], ["Endurance", f.end ?? 0]] as [string, number][])
                    .map(([n, v]) => <div key={n}><dt>{n}</dt><dd>{v}</dd></div>)}</dl>
                <p>Weapon: {f.weapon ? `${f.weapon.n} (+${f.weapon.v})` : "none"}</p>
                {!!f.extra?.length && <p>Also carrying: {f.extra.map(g => `${g.n} (+${g.v})`).join(", ")}</p>}
                <p>Armor: {worn(f).length ? worn(f).map(g => `${g.n} (+${g.v}, ${covers(g.n).join("/")})`).join("; ") : "none"}</p>
                <p>Cash: {f.cash === undefined ? "unknown" : `$${f.cash}`}{k === state.player && f.bank !== undefined && `, bank: $${f.bank}`}</p>
                <p>XP: {f.xp} of {f.lvl * 50}</p>
                {Object.entries(f.train ?? {}).some(([, n]) => n > 0) && <p>Training: {Object.entries(f.train ?? {})
                    .filter(([, n]) => n > 0).map(([a, n]) => `${a} ${n}/${SESSIONS}`).join(", ")}</p>}</>}
        </section>)}
        {state.log.length > 0 && <><h2>Recent activity</h2>{state.log.map((l, i) => <p key={i}>{l}</p>)}</>}
    </main>;
}
