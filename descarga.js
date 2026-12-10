// ====================================================================
// 🚛 DESCARGA SUGERIDA
// El operador ingresa los productos de la guía de despacho (producto, PP y toneladas)
// y el sistema sugiere en qué ubicaciones descargar, manteniendo cada PP agrupada.
// No guarda nada: calcula con el stock registrado en este momento.
// Depende de app.js: db, maestroProductos, BODEGAS, EXCEPCIONES, pesosValidos, formatearMascara
// Depende de mapa.js: MAPA_PRODUCTOS (lista de productos) y MAPAS_BODEGA (posición de las zonas)
// Opcional: ocupacion.js (ocupColor) para los colores de semáforo
// Lectura con la cámara: Tesseract.js (se descarga solo desde jsDelivr la primera vez que se usa)
// ====================================================================

const DS = { MAX_LINEAS: 8, KG_MINIMO: 0.5 };   // KG_MINIMO: por debajo de esto un saldo es "polvo" decimal y se ignora
let dsContadorLineas = 0;
let dsDesdeFoto = false;      // los datos del formulario vienen de la lectura de una foto
let dsWorker = null;          // lector de texto (se reutiliza mientras la pantalla está abierta)
let dsOcrOcupado = false;
let dsUltimaConfianza = null;  // confianza (0-100) de la última lectura

// ---------- Peso del bulto y conversión toneladas -> bultos ----------

// Aprende del stock ya registrado cuánto pesa el bulto de cada PP y de cada producto
function dsPesosInferidos() {
    const porPP = {}, porCod = {};
    for (const loc in db) {
        for (const pp in db[loc]) {
            const it = db[loc][pp];
            if (!(it.kg > 0 && it.bultos > 0)) continue;
            const ratio = it.kg / it.bultos;
            const peso = pesosValidos.find(w => Math.abs(ratio - w) / w < 0.005);
            if (!peso) continue;
            (porPP[pp] = porPP[pp] || {})[peso] = (porPP[pp][peso] || 0) + it.bultos;
            const cod = (maestroProductos[pp] || {}).codigo;
            if (cod) (porCod[cod] = porCod[cod] || {})[peso] = (porCod[cod][peso] || 0) + it.bultos;
        }
    }
    const moda = (o) => { let mejor = null, n = 0; for (const p in o) if (o[p] > n) { n = o[p]; mejor = Number(p); } return mejor; };
    return { pp: (pp) => porPP[pp] ? moda(porPP[pp]) : null, cod: (c) => porCod[c] ? moda(porCod[c]) : null };
}

// Un peso "divide justo" si los kilos son un múltiplo de ese peso con muy poca diferencia (tol, en kilos).
// Así 24.500 kg no se confunde con bultos de 907,2 kg (27 x 907,2 = 24.494 kg): son 28 bultos de 875 kg.
const dsExacto = (kg, peso, tol = 0.5) => { const n = Math.round(kg / peso); return n >= 1 && Math.abs(kg - n * peso) <= tol; };
const DS_TOL_FINA = 0.5;      // toneladas escritas con 3 o más decimales (como en la línea "NOTA: EL PESO …")
const DS_TOL_GRUESA = 20;     // toneladas redondeadas (1 o 2 decimales): se avisan las otras opciones cercanas

// Devuelve { peso, bultos, exacto, origen, ambiguo, alternativas } para una cantidad en kilos.
// "unidades" es el N° de sacos o sacas que dice la guía (opcional): si cada unidad pesa 500 kg o más,
// cada saca es un bulto; si son sacos de 25 kg, se usa el peso de bulto del producto.
function dsBultos(kg, codigo, pp, inferidos, pesoForzado, unidades, decimales = 4) {
    const vacio = { peso: null, bultos: 0, exacto: false, origen: '', ambiguo: false, alternativas: [] };
    if (!(kg > 0)) return vacio;

    if (!pesoForzado && unidades > 0 && kg / unidades >= 500) {
        const pesoSaca = Math.round((kg / unidades) * 10) / 10;
        return { peso: pesoSaca, bultos: unidades, exacto: true, origen: `${unidades} ${unidades === 1 ? 'saca' : 'sacas'} de la guía`, ambiguo: false, alternativas: [] };
    }

    let peso = pesoForzado || inferidos.pp(pp) || inferidos.cod(codigo);
    let origen = pesoForzado ? 'elegido por ti' : (peso ? 'según el stock de este producto' : '');
    const tolPeso = decimales < 3 ? DS_TOL_GRUESA : DS_TOL_FINA;
    if (!pesoForzado && peso && !dsExacto(kg, peso, tolPeso)) { peso = null; origen = ''; }

    let alternativas = [];
    if (!peso) {
        const fina = pesosValidos.filter(p => dsExacto(kg, p, DS_TOL_FINA));
        const gruesa = decimales < 3 ? pesosValidos.filter(p => dsExacto(kg, p, DS_TOL_GRUESA)) : fina;
        const posibles = fina.concat(gruesa.filter(p => !fina.includes(p)));
        peso = posibles[0] || null;
        origen = peso ? 'peso estándar que divide justo' : '';
        alternativas = posibles.slice(1).map(p => ({ peso: p, bultos: Math.round(kg / p) }));
    }
    if (!peso) return { peso: pesosValidos[0], bultos: Math.ceil(kg / pesosValidos[0]), exacto: false, origen: 'aproximado', ambiguo: false, alternativas: [] };
    const n = kg / peso;
    const exacto = dsExacto(kg, peso, tolPeso);
    return { peso, bultos: exacto ? Math.round(n) : Math.ceil(n), exacto, origen, ambiguo: alternativas.length > 0, alternativas };
}

// ---------- Estado de las ubicaciones ----------

function dsEstado() {
    const estado = {};
    let orden = 0;
    Object.keys(BODEGAS).forEach(clave => {
        BODEGAS[clave].layout.forEach(item => {
            if (!Array.isArray(item)) return;
            const [id, cap] = item;
            let usados = 0;
            if (db[id]) for (const pp in db[id]) { const it = db[id][pp]; if ((it.kg || 0) >= DS.KG_MINIMO) usados += it.bultos || 0; }
            usados = Math.round(usados * 100) / 100;
            const zona = (typeof MAPAS_BODEGA !== 'undefined' && MAPAS_BODEGA[clave] && MAPAS_BODEGA[clave].zonas[id]) || null;
            estado[id] = {
                id, bodega: clave, cap, orden: orden++,
                libre: Math.max(0, Math.floor(cap - usados + 0.05)),      // bultos libres enteros
                excepcion: EXCEPCIONES.includes(id),
                cx: zona ? zona[0] + zona[2] / 2 : null,
                cy: zona ? zona[1] + zona[3] / 2 : null
            };
        });
    });
    return estado;
}

function dsDist(a, b) {
    if (a.bodega !== b.bodega) return Infinity;
    if (a.cx === null || b.cx === null) return Math.abs(a.orden - b.orden) * 1000;
    return Math.hypot(a.cx - b.cx, a.cy - b.cy);
}
const dsDistMin = (e, refs) => refs.length ? Math.min(...refs.map(r => dsDist(r, e))) : 0;

// Dónde está cada PP y cada producto hoy
function dsPresencia() {
    const ppEn = {}, codEn = {};
    for (const loc in db) {
        for (const pp in db[loc]) {
            if ((db[loc][pp].kg || 0) < DS.KG_MINIMO) continue;
            const b = Math.round((db[loc][pp].bultos || 0) * 100) / 100;
            if (!(b > 0)) continue;
            (ppEn[pp] = ppEn[pp] || []).push({ id: loc, bultos: b });
            const cod = (maestroProductos[pp] || {}).codigo;
            if (cod) {
                const lista = (codEn[cod] = codEn[cod] || []);
                const ya = lista.find(x => x.id === loc);
                if (ya) ya.bultos += b; else lista.push({ id: loc, bultos: b });
            }
        }
    }
    return { ppEn, codEn };
}

// ---------- Algoritmo de sugerencia ----------

function dsAsignarLinea(linea, estado, pres) {
    const asign = [];
    let falta = linea.bultos;

    const tomar = (e, motivo) => {
        const t = Math.min(e.libre, falta);
        if (t <= 0) return 0;
        const antes = e.cap - e.libre;
        e.libre -= t; falta -= t;
        const previa = asign.find(a => a.id === e.id);
        if (previa) { previa.bultos += t; previa.despues = e.cap - e.libre; }
        else asign.push({ id: e.id, bultos: t, antes, despues: e.cap - e.libre, cap: e.cap, motivo });
        return t;
    };
    const aEstado = (lista) => lista.map(x => estado[x.id]).filter(Boolean);
    const anclasPP = aEstado((pres.ppEn[linea.pp] || []).slice().sort((a, b) => b.bultos - a.bultos));
    const bultosPP = (e) => Math.round(((pres.ppEn[linea.pp] || []).find(x => x.id === e.id) || {}).bultos || 0);
    const anclasCod = aEstado((pres.codEn[linea.codigo] || []).slice().sort((a, b) => b.bultos - a.bultos)).filter(e => !anclasPP.includes(e));

    // A) Completar donde ya está esta PP
    if (anclasPP.length) {
        const caben = anclasPP.filter(e => e.libre >= falta).sort((a, b) => (a.libre - falta) - (b.libre - falta));
        if (caben.length) tomar(caben[0], `Ya hay ${bultosPP(caben[0])} bultos de esta PP aquí`);
        else anclasPP.forEach(e => { if (falta > 0) tomar(e, `Ya hay ${bultosPP(e)} bultos de esta PP aquí`); });
    }

    // B) Ubicaciones vecinas de donde está esta PP
    if (falta > 0 && anclasPP.length) {
        const vecinos = Object.values(estado)
            .filter(e => !e.excepcion && e.libre > 0 && !anclasPP.includes(e))
            .map(e => ({ e, d: dsDistMin(e, anclasPP) }))
            .filter(x => isFinite(x.d))
            .sort((a, b) => a.d - b.d || a.e.libre - b.e.libre);
        const cercanos = vecinos.slice(0, 3).filter(x => x.e.libre >= falta).sort((a, b) => (a.e.libre - falta) - (b.e.libre - falta));
        if (cercanos.length) {
            const ancla = anclasPP.slice().sort((a, b) => dsDist(a, cercanos[0].e) - dsDist(b, cercanos[0].e))[0];
            tomar(cercanos[0].e, `Al lado de ${ancla.id}, donde está esta PP`);
        } else {
            vecinos.forEach(x => {
                if (falta <= 0) return;
                const ancla = anclasPP.slice().sort((a, b) => dsDist(a, x.e) - dsDist(b, x.e))[0];
                tomar(x.e, `Cerca de ${ancla.id}, donde está esta PP`);
            });
        }
    }

    // C) PP nueva (o que no alcanzó): una sola ubicación donde quepa todo, empezando por las más llenas
    if (falta > 0) {
        const refs = anclasPP.length ? anclasPP : anclasCod;
        const libres = Object.values(estado).filter(e => !e.excepcion && e.libre > 0);
        let caben = libres.filter(e => e.libre >= falta);
        if (caben.length) {
            if (refs.length) {
                const mismas = caben.filter(e => refs.some(r => r.bodega === e.bodega));
                if (mismas.length) caben = mismas;
            }
            caben.sort((a, b) => (a.libre - falta) - (b.libre - falta) || dsDistMin(a, refs) - dsDistMin(b, refs));
            const e = caben[0];
            const cerca = anclasCod.length ? anclasCod.slice().sort((a, b) => dsDist(a, e) - dsDist(b, e))[0] : null;
            const motivo = (cerca && isFinite(dsDist(cerca, e)))
                ? `Cerca de ${cerca.id}, donde hay el mismo material · espacio justo`
                : `Espacio justo: completa una ubicación (quedan ${e.libre - falta} libres)`;
            tomar(e, motivo);
        } else if (libres.length) {
            // D) No cabe en una sola: se parte de la ubicación con más espacio y se sigue con sus vecinas
            const baseCand = refs.length ? libres.filter(e => refs.some(r => r.bodega === e.bodega)) : [];
            const base = (baseCand.length ? baseCand : libres).slice().sort((a, b) => b.libre - a.libre)[0];
            tomar(base, 'Es la ubicación con más espacio libre');
            libres.filter(e => e !== base && isFinite(dsDist(base, e)))
                .sort((a, b) => dsDist(base, a) - dsDist(base, b) || a.libre - b.libre)
                .forEach(e => { if (falta > 0) tomar(e, `Contigua a ${base.id}`); });
            libres.filter(e => e.bodega !== base.bodega).sort((a, b) => b.libre - a.libre)
                .forEach(e => { if (falta > 0) tomar(e, 'Otra bodega: no queda espacio cerca'); });
        }
    }

    // E) Último recurso: zonas de excepción
    if (falta > 0) {
        Object.values(estado).filter(e => e.excepcion && e.libre > 0).sort((a, b) => b.libre - a.libre)
            .forEach(e => { if (falta > 0) tomar(e, 'Zona de excepción (no hay otro espacio)'); });
    }
    return { linea, asignaciones: asign, faltan: falta };
}

// lineas: [{ codigo, pp, kg, bultos }]  ->  una sugerencia por línea (el espacio se descuenta de línea en línea)
function dsSugerir(lineas) {
    const estado = dsEstado();
    const pres = dsPresencia();
    // Si una misma PP aparece dos veces en la guía, se suma
    const unidas = [];
    lineas.forEach(l => {
        const igual = unidas.find(u => u.pp === l.pp && u.codigo === l.codigo);
        if (igual) { igual.bultos += l.bultos; igual.kg += l.kg; } else unidas.push({ ...l });
    });
    return unidas.map(l => dsAsignarLinea(l, estado, pres));
}

// ====================================================================
// Pantalla del operador
// ====================================================================

function dsAsegurarModal() {
    if (document.getElementById('modal-descarga')) return;
    const estilo = document.createElement('style');
    estilo.textContent = `
        #modal-descarga input, #modal-descarga select {
            font-size: 15px !important; padding: 9px 10px !important; height: auto !important;
            border: 1px solid #cbd5e0 !important; border-radius: 6px !important; background: #fff !important;
            box-shadow: none !important; box-sizing: border-box; width: 100%;
        }
        #modal-descarga label { display: block; font-size: 11px; font-weight: bold; color: #718096; margin-bottom: 3px; }
        #modal-descarga input[type="checkbox"] { width: 22px !important; height: 22px !important; padding: 0 !important; margin: 0 !important; flex-shrink: 0; accent-color: #2b6cb0; }
        @media (max-width: 600px) { #modal-descarga > div { width: 100% !important; max-width: 100% !important; } }`;
    document.head.appendChild(estilo);

    const modal = document.createElement('div');
    modal.id = 'modal-descarga';
    modal.style.cssText = 'display: none; position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.6); z-index: 10003; justify-content: center; align-items: flex-start; padding-top: 40px; box-sizing: border-box;';
    modal.innerHTML = `
        <div style="background: white; padding: 16px; border-radius: 10px; max-width: 640px; width: 95%; max-height: 90vh; overflow-y: auto; box-sizing: border-box;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                <h3 style="margin: 0; color: #2d3748;">🚛 Descarga sugerida</h3>
                <button onclick="cerrarModalDescarga()" style="background: #e53e3e; color: white; border: none; width: 28px; height: 28px; border-radius: 50%; cursor: pointer; font-weight: bold;">✕</button>
            </div>
            <div style="font-size: 12px; color: #718096; margin-bottom: 10px;">Toma una foto de la guía de despacho (o ingresa los productos a mano). El sistema sugiere dónde descargar cada uno, manteniendo cada PP agrupada. La foto se lee en tu celular: no se guarda ni se envía a ningún lado.</div>
            <div style="display: flex; gap: 8px; margin-bottom: 8px;">
                <button id="ds-btn-camara" onclick="document.getElementById('ds-input-camara').click()" style="flex: 1; background: #2b6cb0; color: #fff; border: none; padding: 12px 14px; border-radius: 8px; cursor: pointer; font-weight: bold; font-size: 14px;">📷 Leer la guía con la cámara</button>
                <button id="ds-btn-galeria" onclick="document.getElementById('ds-input-galeria').click()" style="background: #fff; color: #4a5568; border: 1px solid #cbd5e0; padding: 12px; border-radius: 8px; cursor: pointer; font-size: 13px;">🖼️ Galería</button>
            </div>
            <input type="file" id="ds-input-camara" accept="image/*" capture="environment" style="display: none;" onchange="dsFotoElegida(this)">
            <input type="file" id="ds-input-galeria" accept="image/*" style="display: none;" onchange="dsFotoElegida(this)">
            <div id="ds-ocr-estado"></div>
            <div id="ds-foto"></div>
            <div id="ds-lineas"></div>
            <label id="ds-confirmar-wrap" style="display: none; align-items: center; gap: 10px; margin-top: 10px; padding: 10px; border: 2px solid #dd6b20; border-radius: 8px; background: #fffaf0; font-size: 13px !important; color: #744210 !important; font-weight: bold; cursor: pointer;">
                <input type="checkbox" id="ds-confirmar"> Verifiqué el producto, la PP y las cantidades contra la guía impresa
            </label>
            <div style="display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px;">
                <button id="ds-btn-agregar" onclick="dsAgregarLinea()" style="background: #e2e8f0; color: #4a5568; border: none; padding: 9px 14px; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 13px;">+ Agregar producto</button>
                <button onclick="dsCalcular()" style="flex: 1; background: #2b6cb0; color: white; border: none; padding: 10px 14px; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 14px;">Calcular dónde descargar</button>
                <button onclick="dsNuevaGuia()" style="background: #fff; color: #718096; border: 1px solid #cbd5e0; padding: 9px 14px; border-radius: 6px; cursor: pointer; font-size: 13px;">Nueva guía</button>
            </div>
            <div id="ds-resultado" style="margin-top: 14px;"></div>
        </div>`;
    document.body.appendChild(modal);
}

function abrirModalDescarga() {
    dsAsegurarModal();
    document.getElementById('modal-descarga').style.display = 'flex';
    if (!document.querySelector('#ds-lineas .ds-linea')) dsNuevaGuia();
}

function cerrarModalDescarga() {
    const m = document.getElementById('modal-descarga');
    if (m) m.style.display = 'none';
    dsLiberarLector();
}

function dsNuevaGuia() {
    document.getElementById('ds-lineas').innerHTML = '';
    document.getElementById('ds-resultado').innerHTML = '';
    document.getElementById('ds-foto').innerHTML = '';
    document.getElementById('ds-ocr-estado').innerHTML = '';
    dsDesdeFoto = false;
    const w = document.getElementById('ds-confirmar-wrap');
    if (w) { w.style.display = 'none'; document.getElementById('ds-confirmar').checked = false; }
    dsContadorLineas = 0;
    dsAgregarLinea();
}

function dsAgregarLinea() {
    const cont = document.getElementById('ds-lineas');
    if (cont.querySelectorAll('.ds-linea').length >= DS.MAX_LINEAS) { alert(`Máximo ${DS.MAX_LINEAS} productos por guía.`); return; }
    const i = ++dsContadorLineas;
    const productos = (typeof MAPA_PRODUCTOS !== 'undefined') ? MAPA_PRODUCTOS : [];
    const div = document.createElement('div');
    div.className = 'ds-linea';
    div.dataset.i = i;
    div.style.cssText = 'border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; margin-bottom: 8px; background: #f8fafc;';
    div.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
            <span style="font-size: 12px; font-weight: bold; color: #2b6cb0;">Producto <span class="ds-num"></span></span>
            <button onclick="dsQuitarLinea(${i})" title="Quitar" style="background: none; border: none; color: #a0aec0; cursor: pointer; font-size: 16px;">✕</button>
        </div>
        <label>Producto</label>
        <select id="ds-prod-${i}" onchange="dsVistaPrevia(${i})">
            <option value="">Selecciona producto...</option>
            ${productos.map(p => `<option value="${p.codigo}">${p.nombre}</option>`).join('')}
        </select>
        <div style="display: flex; gap: 8px; margin-top: 8px;">
            <div style="flex: 1.2;"><label>PP</label><input id="ds-pp-${i}" type="text" inputmode="numeric" maxlength="8" placeholder="00-00-00" oninput="formatearMascara(this); dsVistaPrevia(${i}); dsRevisarTodasLasPP()"></div>
            <div style="flex: 1.1;"><label>Toneladas</label><input id="ds-ton-${i}" type="number" inputmode="decimal" min="0" step="0.0001" placeholder="21.6000" oninput="dsVistaPrevia(${i})"></div>
            <div style="flex: 1;"><label>N° sacos/sacas</label><input id="ds-uni-${i}" type="number" inputmode="numeric" min="0" step="1" placeholder="24" oninput="dsVistaPrevia(${i})"></div>
        </div>
        <div style="font-size: 10px; color: #a0aec0; margin-top: 4px;">Toneladas: el número de la línea «NOTA: EL PESO … ES DE … TONELADAS» (con sus decimales). N° sacos/sacas: el que dice «… SACAS» o «… SACOS» en el detalle.</div>
        <div id="ds-prev-${i}" style="font-size: 12px; color: #718096; margin-top: 6px; min-height: 16px;"></div>
        <div id="ds-avisos-${i}" style="font-size: 11px; margin-top: 4px;"></div>
        <div id="ds-pp-stock-${i}" style="font-size: 11px; margin-top: 2px;"></div>`;
    cont.appendChild(div);
    dsNumerar();
}

function dsQuitarLinea(i) {
    const cont = document.getElementById('ds-lineas');
    const div = cont.querySelector(`.ds-linea[data-i="${i}"]`);
    if (div) div.remove();
    if (!cont.querySelector('.ds-linea')) dsAgregarLinea();
    dsNumerar();
    dsRevisarTodasLasPP();
}

function dsNumerar() {
    document.querySelectorAll('#ds-lineas .ds-linea').forEach((d, n) => { d.querySelector('.ds-num').textContent = n + 1; });
}

const dsNomProd = (cod) => { const p = (typeof MAPA_PRODUCTOS !== 'undefined' ? MAPA_PRODUCTOS : []).find(x => x.codigo === cod); return p ? p.nombre : cod; };
const dsMiles = (n) => new Intl.NumberFormat('de-DE').format(n);

// Lee los datos de una línea del formulario (si está vacía, devuelve vacia: true)
function dsLeerLinea(div) {
    const i = div.dataset.i;
    const codigo = document.getElementById(`ds-prod-${i}`).value;
    const pp = document.getElementById(`ds-pp-${i}`).value.trim();
    const ton = parseFloat(String(document.getElementById(`ds-ton-${i}`).value).replace(',', '.'));
    const campoUni = document.getElementById(`ds-uni-${i}`);
    const unidades = campoUni ? parseInt(campoUni.value, 10) || 0 : 0;
    const decimales = (String(document.getElementById(`ds-ton-${i}`).value).split(/[.,]/)[1] || '').length;
    return { i, codigo, pp, ton, unidades, decimales, vacia: !codigo && !pp && !(ton > 0) && !unidades };
}

function dsVistaPrevia(i) {
    const div = document.querySelector(`.ds-linea[data-i="${i}"]`);
    if (!div) return;
    const l = dsLeerLinea(div);
    const prev = document.getElementById(`ds-prev-${i}`);
    if (!(l.ton > 0)) { prev.innerHTML = ''; return; }
    const kg = Math.round(l.ton * 1000);
    const r = dsBultos(kg, l.codigo, l.pp, dsPesosInferidos(), div.dataset.peso ? Number(div.dataset.peso) : null, l.unidades, l.decimales);
    const opciones = pesosValidos.map(p => `<option value="${p}" ${p === r.peso ? 'selected' : ''}>${dsMiles(p)} kg</option>`).join('');
    const aviso = r.ambiguo
        ? `<div style="color: #b7791f; margin-top: 2px;">⚠️ También podría ser ${r.alternativas.map(a => `${a.bultos} bultos de ${dsMiles(a.peso)} kg`).join(' o ')}. Indica los sacos/sacas o elige el peso abajo.</div>`
        : (r.exacto ? '' : '<div style="color: #c53030; margin-top: 2px;">No es exacto: revisa las toneladas, los sacos o el peso del bulto.</div>');
    prev.innerHTML = `<b style="color: ${r.exacto ? '#276749' : '#c53030'};">${r.bultos} bultos</b> de ${dsMiles(r.peso)} kg
        <span style="color: #a0aec0;">(${dsMiles(kg)} kg${r.origen ? ' · ' + r.origen : ''})</span>${aviso}
        <select onchange="dsForzarPeso(${i}, this.value)" style="margin-top: 4px; padding: 4px 6px !important; font-size: 12px !important; width: auto !important;">${opciones}</select>`;
}

function dsForzarPeso(i, peso) {
    const div = document.querySelector(`.ds-linea[data-i="${i}"]`);
    if (div) { div.dataset.peso = peso; dsVistaPrevia(i); }
}

function dsCalcular() {
    if (dsDesdeFoto && !document.getElementById('ds-confirmar').checked) {
        alert('Compara los datos con la guía impresa y marca la casilla "Verifiqué…" antes de calcular.');
        return;
    }
    const divs = [...document.querySelectorAll('#ds-lineas .ds-linea')];
    const inferidos = dsPesosInferidos();
    const lineas = [];
    for (const div of divs) {
        const l = dsLeerLinea(div);
        if (l.vacia) continue;
        const n = divs.indexOf(div) + 1;
        if (!l.codigo) { alert(`Producto ${n}: selecciona el producto.`); return; }
        if (!/^\d{2}-\d{2}-\d{2}$/.test(l.pp)) { alert(`Producto ${n}: ingresa la PP completa (00-00-00).`); return; }
        if (!(l.ton > 0)) { alert(`Producto ${n}: ingresa las toneladas.`); return; }
        const kg = Math.round(l.ton * 1000);
        const b = dsBultos(kg, l.codigo, l.pp, inferidos, div.dataset.peso ? Number(div.dataset.peso) : null, l.unidades, l.decimales);
        lineas.push({ codigo: l.codigo, pp: l.pp, kg, bultos: b.bultos, peso: b.peso, ambiguo: b.ambiguo, alternativas: b.alternativas, exacto: b.exacto });
    }
    if (lineas.length === 0) { alert('Ingresa al menos un producto.'); return; }
    dsMostrar(dsSugerir(lineas));
}

function dsColor(p) {
    if (typeof ocupColor === 'function') return ocupColor(p);
    return p > 90 ? '#e53e3e' : (p > 70 ? '#eabc04' : '#38a169');
}

function dsMostrar(resultados) {
    const hora = new Date().toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false });
    const total = resultados.reduce((s, r) => s + r.linea.bultos, 0);
    const html = resultados.map((r, n) => {
        const l = r.linea;
        const ubis = new Set(r.asignaciones.map(a => a.id)).size;
        const resumen = r.faltan > 0
            ? `<span style="color: #c53030; font-weight: bold;">⚠️ No hay espacio suficiente: faltan ${r.faltan} bultos. Avisa al administrador.</span>`
            : (ubis === 1 ? '<span style="color: #276749; font-weight: bold;">✔ PP agrupada en una sola ubicación</span>'
                : `<span style="color: #b7791f; font-weight: bold;">PP repartida en ${ubis} ubicaciones</span>`);
        const filas = r.asignaciones.map((a, k) => {
            const pctDespues = a.cap > 0 ? Math.round(a.despues / a.cap * 100) : 0;
            return `<div style="display: flex; align-items: center; gap: 10px; padding: 8px 0; ${k > 0 ? 'border-top: 1px solid #edf2f7;' : ''}">
                <div style="min-width: 62px; text-align: center; background: #2b6cb0; color: #fff; font-size: 22px; font-weight: bold; border-radius: 8px; padding: 6px 4px;">${a.id}</div>
                <div style="flex: 1;">
                    <div style="font-size: 15px; font-weight: bold; color: #2d3748;">${a.bultos} bultos${r.asignaciones.length > 1 ? ` <span style="font-weight: normal; color: #a0aec0;">(${k + 1}.º lugar)</span>` : ''}</div>
                    <div style="font-size: 11px; color: #718096;">${a.motivo}</div>
                    <div style="font-size: 11px; color: #a0aec0;">Hoy ${a.antes}/${a.cap} → <b style="color: ${dsColor(pctDespues)};">${a.despues}/${a.cap} (${pctDespues}%)</b></div>
                </div>
            </div>`;
        }).join('');
        const duda = l.ambiguo
            ? `<div style="font-size: 11px; color: #b7791f; margin-bottom: 4px;">⚠️ Se asumió ${l.bultos} bultos de ${dsMiles(l.peso)} kg; también podría ser ${l.alternativas.map(a => `${a.bultos} de ${dsMiles(a.peso)} kg`).join(' o ')}.</div>`
            : (l.exacto === false ? '<div style="font-size: 11px; color: #c53030; margin-bottom: 4px;">⚠️ La cantidad no es exacta: revisa las toneladas.</div>' : '');
        return `<div style="border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px 12px; margin-bottom: 10px;">
            <div style="font-size: 13px; font-weight: bold; color: #2d3748;">${n + 1}. ${dsNomProd(l.codigo)}</div>
            <div style="font-size: 12px; color: #718096; margin-bottom: 4px;">PP ${l.pp} · ${l.bultos} bultos (${dsMiles(l.kg)} kg)</div>${duda}
            <div style="margin-bottom: 4px;">${resumen}</div>
            ${filas || '<div style="color: #c53030; font-size: 12px;">Sin ubicación disponible.</div>'}
        </div>`;
    }).join('');
    const cont = document.getElementById('ds-resultado');
    cont.innerHTML = `
        <div style="font-size: 14px; font-weight: bold; color: #2d3748; margin-bottom: 6px;">Dónde descargar <span style="font-weight: normal; color: #718096;">· ${resultados.length} producto${resultados.length === 1 ? '' : 's'} · ${total} bultos</span></div>
        ${html}
        <div style="font-size: 11px; color: #a0aec0;">Sugerencia según el stock registrado a las ${hora}. Si ya se descargó otro camión que todavía no se registró, el espacio puede haber cambiado. La decisión final es del operador.</div>`;
    if (cont.scrollIntoView) cont.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ====================================================================
// 🔎 Revisión de la PP contra el stock
// - Si la PP ya está en el stock: se confirma (y dónde está).
// - Si no está pero se parece mucho a una que sí está (1 dígito de diferencia): se avisa, con un botón para usarla.
//   (No se avisa si esa PP parecida viene en otra línea de la misma guía: son PP distintas, como 13-06-26 y 14-06-26.)
// - Si no se parece a ninguna: se informa que es una PP nueva.
// ====================================================================

const dsSoloDigitos = (pp) => String(pp).replace(/\D/g, '');

function dsDiferenciasPP(a, b) {
    const x = dsSoloDigitos(a), y = dsSoloDigitos(b);
    if (x.length !== 6 || y.length !== 6) return 99;
    let d = 0;
    for (let i = 0; i < 6; i++) if (x[i] !== y[i]) d++;
    return d;
}

function dsUbicacionesDePP(ppEn, pp, max) {
    const ubis = (ppEn[pp] || []).slice().sort((a, b) => b.bultos - a.bultos);
    return { lista: ubis.slice(0, max).map(u => ({ id: u.id, bultos: Math.round(u.bultos) })), mas: Math.max(0, ubis.length - max) };
}

// ppsDeLaGuia: las PP de las OTRAS líneas de la guía
function dsRevisarPPContraStock(pp, ppsDeLaGuia) {
    if (!/^\d{2}-\d{2}-\d{2}$/.test(pp)) return { estado: 'incompleta' };
    const { ppEn } = dsPresencia();
    if (ppEn[pp]) return { estado: 'existe', ...dsUbicacionesDePP(ppEn, pp, 3) };
    const parecidas = Object.keys(ppEn).filter(p => p !== pp && !(ppsDeLaGuia || []).includes(p) && dsDiferenciasPP(p, pp) === 1);
    if (parecidas.length > 0) {
        return { estado: 'parecida', parecidas: parecidas.slice(0, 3).map(p => ({ pp: p, ...dsUbicacionesDePP(ppEn, p, 2) })) };
    }
    return { estado: 'nueva' };
}

const dsTextoUbis = (r) => r.lista.map(u => `${u.id} (${u.bultos} bultos)`).join(', ') + (r.mas > 0 ? ` y ${r.mas} más` : '');

function dsRevisarTodasLasPP() {
    const lineas = [...document.querySelectorAll('#ds-lineas .ds-linea')];
    const valores = lineas.map(d => ({ i: d.dataset.i, pp: (document.getElementById(`ds-pp-${d.dataset.i}`) || {}).value || '' }));
    valores.forEach(({ i, pp }) => {
        const cont = document.getElementById(`ds-pp-stock-${i}`);
        if (!cont) return;
        const otras = valores.filter(v => v.i !== i && v.pp.trim()).map(v => v.pp.trim());
        const r = dsRevisarPPContraStock(pp.trim(), otras);
        if (r.estado === 'existe') {
            cont.innerHTML = `<div style="color: #276749;">✔ Esta PP ya está en el stock: ${dsTextoUbis(r)}</div>`;
            if (dsDesdeFoto) dsResaltar(`ds-pp-${i}`, '#38a169');
        } else if (r.estado === 'parecida') {
            cont.innerHTML = r.parecidas.map(p => `<div style="color: #b7791f; font-weight: bold;">⚠️ Esta PP no está en el stock, pero se parece a la ${p.pp} (${dsTextoUbis(p)}), que sí está: ¿es esa?
                <button type="button" onclick="dsUsarPP(${i}, '${p.pp}')" style="margin-left: 4px; background: #dd6b20; color: #fff; border: none; border-radius: 4px; padding: 2px 8px; font-size: 11px; cursor: pointer;">Usar ${p.pp}</button></div>`).join('')
                + '<div style="color: #a0aec0;">Si es una PP nueva, ignora este aviso.</div>';
        } else if (r.estado === 'nueva') {
            cont.innerHTML = '<div style="color: #718096;">PP nueva: no hay stock registrado con esta PP.</div>';
        } else {
            cont.innerHTML = '';
        }
    });
}

function dsUsarPP(i, pp) {
    const campo = document.getElementById(`ds-pp-${i}`);
    if (!campo) return;
    campo.value = pp;
    campo.style.removeProperty('border');
    dsVistaPrevia(i);
    dsRevisarTodasLasPP();
}

// ====================================================================
// 📷 Lectura de la guía con la cámara
// La foto se procesa en el celular. Se leen: código, PP, toneladas y N° de sacos/sacas.
// La PP es lo que más se confunde, por eso el operador siempre debe confirmarla con el papel.
// ====================================================================

const DS_LECTOR = {
    SCRIPT: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
    IDIOMA_RUTA: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/spa/4.0.0',
    LADO_MAXIMO: 2800,       // píxeles del lado más largo de la foto
    CONFIANZA_MINIMA: 45,    // por debajo de esto la foto se rechaza (muy borrosa u oscura)
    CONFIANZA_BUENA: 58      // por debajo de esto se avisa que la foto es de calidad media
};

const DS_A_LETRA = { '0': 'O', '1': 'I', '5': 'S', '8': 'B', '6': 'G' };
const DS_A_DIGITO = { O: '0', Q: '0', D: '0', S: '5', I: '1', L: '1', B: '8', Z: '2', G: '6', J: '3', T: '7' };
const DS_MESES = { ENE: 1, FEB: 2, MAR: 3, ABR: 4, MAY: 5, JUN: 6, JUL: 7, AGO: 8, SEP: 9, SET: 9, OCT: 10, NOV: 11, DIC: 12 };

// ---------- Interpretación del texto leído ----------

// Corrige las confusiones típicas (O por 0, S por 5…) en un código tipo PTAB030315
function dsNormCodigo(tok) {
    const t = String(tok).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (t.length < 9) return null;
    const cab = [...t.slice(0, 4)].map(c => DS_A_LETRA[c] || c).join('');
    const num = [...t.slice(4, 10)].map(c => DS_A_DIGITO[c] || c).join('');
    return (cab + num).padEnd(10, '?');
}

// Entre varias lecturas del mismo código, gana el que más se parece a un código de tu lista
function dsVotarCodigo(tokens, catalogo) {
    const votos = {};
    tokens.forEach(tok => {
        const n = dsNormCodigo(tok);
        if (!n) return;
        let mejor = null, dist = 99;
        catalogo.forEach(c => { let d = 0; for (let i = 0; i < 10; i++) if (c[i] !== n[i]) d++; if (d < dist) { dist = d; mejor = c; } });
        if (dist <= 2) votos[mejor] = (votos[mejor] || 0) + (3 - dist);
    });
    const orden = Object.entries(votos).sort((a, b) => b[1] - a[1]);
    return orden.length ? orden[0][0] : null;
}

// "Emitido : 18-NOV-2026" -> { anio: 2026, mes: 11 }
function dsExtraerEmision(texto) {
    const m = String(texto).match(/Emitid[oa]?\s*[:;|]?\s*(\d{1,2})\s*[-–./]\s*([A-Z0-9]{3})\s*[-–./]\s*(\d{4})/i);
    if (!m) return null;
    const mes = DS_MESES[m[2].toUpperCase().replace(/0/g, 'O').replace(/1/g, 'I')];
    return mes ? { dia: +m[1], mes, anio: +m[3] } : null;
}

// La PP (NN-MM-AA) suele coincidir en mes y año con la fecha de la guía, o con 1 o 2 meses antes
function dsPPCalzaConEmision(pp, emision) {
    if (!pp || !emision) return null;
    const partes = pp.split('-').map(Number);
    const mm = partes[1], aa = partes[2];
    if (!(mm >= 1 && mm <= 12)) return false;
    const mesPP = aa * 12 + mm, mesEm = (emision.anio % 100) * 12 + emision.mes;
    return mesPP <= mesEm && mesPP >= mesEm - 2;
}

// ¿Cuántos kilos pesa cada saco/saca? Debe ser un peso conocido (25 kg o alguno de la tabla)
function dsPesoPorUnidadPlausible(kgPorUnidad) {
    return Math.abs(kgPorUnidad - 25) <= 0.6 || pesosValidos.some(p => Math.abs(kgPorUnidad - p) / p < 0.012);
}

// Devuelve { emision, lineas: [{ codigo, pp, tonTexto, ton, unidades, unidadesOk, ppFecha }], posiblesFaltantes }
function dsExtraerGuia(texto, catalogoOpcional) {
    const catalogo = catalogoOpcional || ((typeof MAPA_PRODUCTOS !== 'undefined') ? MAPA_PRODUCTOS : []).map(p => p.codigo);
    const t = String(texto || '').replace(/\r/g, '');
    const emision = dsExtraerEmision(t);

    // Cada producto termina en su línea "…ES DE 24.5000 TONELADAS"
    const cortes = [...t.matchAll(/(\d{1,3}[.,]\d{3,4})\s*TONELADAS/gi)];
    const bloques = [];
    let ini = Math.max(0, t.search(/Detalle/i));
    cortes.forEach(m => { bloques.push({ texto: t.slice(ini, m.index + m[0].length), tonTexto: m[1].replace(',', '.') }); ini = m.index + m[0].length; });

    const lineas = bloques.map(b => {
        const codigo = dsVotarCodigo([...b.texto.matchAll(/P[A-Z0-9]{2}[A-Z0-9]{7,9}/gi)].map(m => m[0]), catalogo);

        // PP: formato limpio NN-NN-NN (el "/" o el "." pueden venir de un trazo de lápiz); si no, el pegado "0410-25" junto a LEY
        let pp = null;
        const iley = b.texto.search(/LEY/i);
        const limpios = [...b.texto.matchAll(/\b(\d{2})[-–—./](\d{2})[-–—./](\d{2})\b/g)];
        const antesLey = limpios.filter(m => iley < 0 || m.index < iley).pop();
        if (antesLey) pp = `${antesLey[1]}-${antesLey[2]}-${antesLey[3]}`;
        else if (limpios.length) pp = `${limpios[0][1]}-${limpios[0][2]}-${limpios[0][3]}`;
        else {
            const zona = iley > 0 ? b.texto.slice(Math.max(0, iley - 60), iley) : b.texto;
            const suelto = [...zona.matchAll(/(\d{2})\s?(\d{2})\s?[-–—.]?\s?(\d{2})(?!\d)/g)].pop();
            if (suelto) pp = `${suelto[1]}-${suelto[2]}-${suelto[3]}`;
        }

        // N° de sacos/sacas ("864 SACOS", "24 SACAS"), sin confundirlo con la lista "ID. SACAS: 1, 2, 3"
        const ms = [...b.texto.matchAll(/(\d{1,4})\s*SAC[OA]S\b(?!\s*:)/gi)].filter(m => !/ID\.?\s*$/i.test(b.texto.slice(Math.max(0, m.index - 4), m.index)));
        const unidades = ms.length ? +ms[0][1] : null;
        const ton = parseFloat(b.tonTexto);
        const unidadesOk = unidades > 0 && dsPesoPorUnidadPlausible((ton * 1000) / unidades);

        return { codigo, pp, tonTexto: b.tonTexto, ton, unidades, unidadesOk, ppFecha: dsPPCalzaConEmision(pp, emision) };
    });

    // Si hay más líneas que empiezan con un código que productos leídos, se avisa que podría faltar alguno
    const iniciosDeCodigo = t.split('\n').filter(l => /^\s*[|\[(]?\s*P[T1I][A-Z0-9]{2}[A-Z0-9]{6}\b/i.test(l)).length;
    return { emision, lineas, posiblesFaltantes: Math.max(0, iniciosDeCodigo - lineas.length) };
}

// ---------- Foto -> texto ----------

function dsCargarTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = DS_LECTOR.SCRIPT;
        s.onload = () => window.Tesseract ? resolve(window.Tesseract) : reject(new Error('El lector de texto no está disponible'));
        s.onerror = () => reject(new Error('No se pudo descargar el lector de texto'));
        document.head.appendChild(s);
    });
}

function dsLiberarLector() {
    if (dsWorker) { try { dsWorker.terminate(); } catch (e) { /* nada */ } dsWorker = null; }
}

function dsProgresoOCR(m) {
    if (!m) return;
    if (m.status === 'recognizing text') dsEstadoOCR(`Leyendo la guía… ${Math.round((m.progress || 0) * 100)}%`, 'info');
    else if (/loading|initializ/i.test(m.status || '')) dsEstadoOCR('Preparando el lector de texto… (la primera vez descarga unos 8 MB; después queda guardado)', 'info');
}

async function dsOCR(canvas) {
    const T = await dsCargarTesseract();
    if (!dsWorker) dsWorker = await T.createWorker('spa', 1, { langPath: DS_LECTOR.IDIOMA_RUTA, logger: dsProgresoOCR });
    const resultado = await dsWorker.recognize(canvas);
    dsUltimaConfianza = typeof resultado.data.confidence === 'number' ? resultado.data.confidence : null;
    return resultado.data.text;
}

// Abre la foto, corrige su tamaño y genera una miniatura
function dsPrepararImagen(archivo) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(archivo);
        const img = new Image();
        img.onload = () => {
            const k = Math.min(1, DS_LECTOR.LADO_MAXIMO / Math.max(img.naturalWidth, img.naturalHeight));
            const c = document.createElement('canvas');
            c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
            const ctx = c.getContext('2d');
            ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
            ctx.drawImage(img, 0, 0, c.width, c.height);
            URL.revokeObjectURL(url);
            const km = Math.min(1, 1000 / Math.max(c.width, c.height));
            const m = document.createElement('canvas');
            m.width = Math.round(c.width * km); m.height = Math.round(c.height * km);
            m.getContext('2d').drawImage(c, 0, 0, m.width, m.height);
            resolve({ canvas: c, miniatura: m.toDataURL('image/jpeg', 0.75) });
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('No se pudo abrir la imagen')); };
        img.src = url;
    });
}

function dsGirar(canvas, grados) {
    const g = document.createElement('canvas');
    const vertical = Math.abs(grados) === 90;
    g.width = vertical ? canvas.height : canvas.width;
    g.height = vertical ? canvas.width : canvas.height;
    const ctx = g.getContext('2d');
    ctx.translate(g.width / 2, g.height / 2);
    ctx.rotate((grados * Math.PI) / 180);
    ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    return g;
}

// ---------- Pantalla ----------

function dsEstadoOCR(mensaje, tipo) {
    const cont = document.getElementById('ds-ocr-estado');
    if (!cont) return;
    const col = { info: ['#ebf8ff', '#2c5282'], ok: ['#f0fff4', '#276749'], error: ['#fff5f5', '#9b2c2c'], aviso: ['#fffaf0', '#744210'] }[tipo] || ['#f7fafc', '#4a5568'];
    cont.innerHTML = mensaje ? `<div style="background: ${col[0]}; color: ${col[1]}; border-radius: 8px; padding: 8px 10px; font-size: 12px; margin-bottom: 8px;">${mensaje}</div>` : '';
}

function dsMostrarFoto(miniatura) {
    const cont = document.getElementById('ds-foto');
    if (!cont) return;
    cont.innerHTML = miniatura
        ? `<details style="margin-bottom: 8px; border: 1px solid #e2e8f0; border-radius: 8px; padding: 6px 8px;" open>
              <summary style="cursor: pointer; font-size: 12px; font-weight: bold; color: #4a5568;">📄 Foto de la guía (tócala para ampliar)</summary>
              <img src="${miniatura}" alt="Foto de la guía" onclick="this.style.maxHeight = this.style.maxHeight === 'none' ? '160px' : 'none'" style="width: 100%; max-height: 160px; object-fit: cover; object-position: top; border-radius: 6px; margin-top: 6px; cursor: zoom-in;">
           </details>`
        : '';
}

function dsFotoElegida(input) {
    const archivo = input && input.files && input.files[0];
    if (input) input.value = '';
    if (archivo) dsProcesarArchivo(archivo);
}

const DS_CONSEJOS = 'Toma la foto con la hoja entera, de frente, plana, con buena luz y sin sombras (sosteniendo el celular en vertical). También puedes ingresar los datos a mano.';

async function dsProcesarArchivo(archivo) {
    if (dsOcrOcupado) return;
    dsOcrOcupado = true;
    const botones = ['ds-btn-camara', 'ds-btn-galeria'].map(id => document.getElementById(id)).filter(Boolean);
    botones.forEach(b => { b.disabled = true; b.style.opacity = '0.6'; });
    try {
        dsEstadoOCR('Preparando la foto…', 'info');
        const img = await dsPrepararImagen(archivo);
        dsMostrarFoto(img.miniatura);
        dsEstadoOCR('Leyendo la guía… (la primera vez descarga el lector de texto: unos segundos)', 'info');

        // Se lee la foto; si es horizontal y no resultó, se prueba girada y se queda la mejor lectura
        const leer = async (canvas) => { const texto = await dsOCR(canvas); return { guia: dsExtraerGuia(texto), confianza: dsUltimaConfianza }; };
        const sirve = (r) => r.guia.lineas.length > 0 && (r.confianza === null || r.confianza >= DS_LECTOR.CONFIANZA_MINIMA);
        let mejor = await leer(img.canvas);
        if (!sirve(mejor) && img.canvas.width > img.canvas.height) {
            for (const grados of [-90, 90]) {
                dsEstadoOCR('Probando con la foto girada…', 'info');
                const r = await leer(dsGirar(img.canvas, grados));
                if (sirve(r) || (r.confianza || 0) > (mejor.confianza || 0)) mejor = r;
                if (sirve(mejor)) break;
            }
        }
        const guia = mejor.guia;
        if (!sirve(mejor)) {
            const muyMala = mejor.confianza !== null && mejor.confianza < DS_LECTOR.CONFIANZA_MINIMA;
            dsEstadoOCR(`${muyMala ? 'La foto salió muy borrosa u oscura.' : 'No pude leer los productos de la guía.'} ${DS_CONSEJOS}`, 'error');
            return;
        }
        guia.confianza = mejor.confianza;
        dsLlenarDesdeGuia(guia);
    } catch (e) {
        console.error('Lectura de la guía:', e);
        dsEstadoOCR(`No se pudo leer la guía (${e && e.message ? e.message : 'error'}). Revisa la conexión o ingresa los datos a mano.`, 'error');
    } finally {
        dsOcrOcupado = false;
        botones.forEach(b => { b.disabled = false; b.style.opacity = '1'; });
    }
}

function dsResaltar(id, color) {
    const el = document.getElementById(id);
    if (el) el.style.setProperty('border', `2px solid ${color}`, 'important');
}

function dsLlenarDesdeGuia(guia) {
    document.getElementById('ds-lineas').innerHTML = '';
    document.getElementById('ds-resultado').innerHTML = '';
    dsContadorLineas = 0;

    guia.lineas.forEach(l => {
        dsAgregarLinea();
        const i = dsContadorLineas;
        const selector = document.getElementById(`ds-prod-${i}`);
        const reconocido = l.codigo && [...selector.options].some(o => o.value === l.codigo);
        if (reconocido) selector.value = l.codigo;
        if (l.pp) document.getElementById(`ds-pp-${i}`).value = l.pp;
        document.getElementById(`ds-ton-${i}`).value = l.tonTexto;
        if (l.unidades && l.unidadesOk) document.getElementById(`ds-uni-${i}`).value = l.unidades;

        // Avisos de esta línea
        const av = [];
        const ok = (t) => `<div style="color: #276749;">✔ ${t}</div>`;
        const ojo = (t) => `<div style="color: #b7791f; font-weight: bold;">⚠️ ${t}</div>`;
        const mal = (t) => `<div style="color: #c53030; font-weight: bold;">❌ ${t}</div>`;
        av.push(reconocido ? ok(`Producto reconocido (${l.codigo})`) : mal(l.codigo ? `El código ${l.codigo} no está en tu lista: elige el producto` : 'No reconocí el producto: elígelo de la lista'));
        if (!reconocido) dsResaltar(`ds-prod-${i}`, '#e53e3e');
        if (!l.pp) { av.push(mal('No pude leer la PP: escríbela mirando el papel')); dsResaltar(`ds-pp-${i}`, '#e53e3e'); }
        else if (l.ppFecha === false) { av.push(mal(`La PP ${l.pp} no calza con la fecha de la guía (emitida el ${String(guia.emision.dia).padStart(2, '0')}-${String(guia.emision.mes).padStart(2, '0')}-${guia.emision.anio}). Revísala dígito por dígito`)); dsResaltar(`ds-pp-${i}`, '#e53e3e'); }
        else { av.push(ojo('Verifica la PP con el papel: es lo que más se confunde al leer')); dsResaltar(`ds-pp-${i}`, '#dd6b20'); }
        av.push(ok(`Toneladas leídas de la línea «NOTA»: ${l.tonTexto}`));
        if (l.unidades && l.unidadesOk) av.push(ok(`${l.unidades} sacos/sacas de ${dsMiles(Math.round((l.ton * 1000 / l.unidades) * 10) / 10)} kg cada uno`));
        else if (l.unidades) av.push(ojo(`Leí ${l.unidades} sacos/sacas, pero no calzan con las toneladas: no los usé. Escríbelos si quieres afinar`));
        document.getElementById(`ds-avisos-${i}`).innerHTML = av.join('');
        // al corregir la PP a mano, se quita el resaltado de esa casilla
        const campoPP = document.getElementById(`ds-pp-${i}`);
        campoPP.addEventListener('input', () => campoPP.style.removeProperty('border'));
        dsVistaPrevia(i);
    });

    dsDesdeFoto = true;
    dsRevisarTodasLasPP();
    const w = document.getElementById('ds-confirmar-wrap');
    w.style.display = 'flex';
    document.getElementById('ds-confirmar').checked = false;

    const n = guia.lineas.length;
    let msg = `Leí ${n} ${n === 1 ? 'producto' : 'productos'}. <b>Compáralos con la guía en papel</b>, corrige lo que haga falta y marca la casilla antes de calcular.`;
    if (guia.posiblesFaltantes > 0) msg += ` <b>Ojo:</b> la guía parece tener ${guia.posiblesFaltantes} producto(s) más que no pude leer; agrégalos con «+ Agregar producto».`;
    let general = guia.posiblesFaltantes > 0;
    if (!guia.emision) { msg += ' No pude leer la fecha de la guía, así que no pude revisar la PP contra ella: <b>revisa la PP con más cuidado</b>.'; general = true; }
    if (guia.lineas.some(l => !l.codigo)) { msg += ' Hay líneas que no se leyeron bien: la foto puede estar borrosa; si puedes, toma otra.'; general = true; }
    if (typeof guia.confianza === 'number' && guia.confianza < DS_LECTOR.CONFIANZA_BUENA) { msg += ' La foto es de calidad media: revisa todo con más cuidado.'; general = true; }
    dsEstadoOCR(msg, general ? 'aviso' : 'ok');
}
