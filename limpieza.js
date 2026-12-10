// ====================================================================
// 🧹 LIMPIEZA DE DECIMALES Y SALDOS EN CERO DEL INVENTARIO
//
// Problema que resuelve: al sumar y restar kilos y bultos (sobre todo con pesos como 1.088,6 kg)
// quedan restos mínimos, como 0,0000000003 kg. Esa PP no se elimina porque no está en "cero exacto",
// se ve como "0 kg · 0 un." y no se puede retirar porque nadie puede escribir esa cantidad.
//
// Qué hace:
//  1) Antes de cada guardado en Firebase redondea kilos y bultos a 2 decimales y elimina las PP
//     con menos de 0,5 kg (en la práctica, en cero) y las ubicaciones que quedan vacías.
//  2) Ofrece la herramienta "Limpiar saldos en cero" (menú del administrador) para limpiar de una vez
//     lo que ya está guardado, mostrando antes la lista de lo que se eliminaría.
//
// Depende de app.js: db, dbRef, firebase, render, notificar, maestroProductos
// ====================================================================

const LIMPIEZA = { KG_MINIMO: 0.5 };

const limpRedondear = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Recorre el inventario { ubicación: { PP: { kg, bultos } } }.
// Con soloContar = true no modifica nada: solo informa qué haría.
function normalizarInventario(inv, soloContar) {
    const eliminados = [];
    let redondeados = 0;
    if (!inv || typeof inv !== 'object') return { eliminados, redondeados };

    for (const ubi in inv) {
        const lotes = inv[ubi];
        if (!lotes || typeof lotes !== 'object') continue;
        for (const pp in lotes) {
            const it = lotes[pp];
            if (!it || typeof it !== 'object') continue;
            const kg = Number(it.kg) || 0, bultos = Number(it.bultos) || 0;

            if (kg < LIMPIEZA.KG_MINIMO) {
                eliminados.push({ ubi, pp, kg, bultos });
                if (!soloContar) delete lotes[pp];
                continue;
            }
            const kg2 = limpRedondear(kg), bultos2 = limpRedondear(bultos);
            if (kg2 !== it.kg || bultos2 !== it.bultos) {
                redondeados++;
                if (!soloContar) { it.kg = kg2; it.bultos = bultos2; }
            }
        }
        if (!soloContar && Object.keys(lotes).length === 0) delete inv[ubi];
    }
    return { eliminados, redondeados };
}

// ---------- 1) Se limpia automáticamente antes de guardar ----------
(function () {
    if (typeof dbRef === 'undefined' || !dbRef || typeof dbRef.update !== 'function') return;
    const original = dbRef.update.bind(dbRef);
    dbRef.update = function (datos) {
        try {
            if (datos && datos.inventario && typeof datos.inventario === 'object') {
                const r = normalizarInventario(datos.inventario);
                if (r.eliminados.length > 0) {
                    console.info('Limpieza de inventario: se eliminaron saldos en cero', r.eliminados);
                    if (typeof notificar === 'function') notificar(`Se limpiaron ${r.eliminados.length} saldo(s) en cero`, 'info');
                }
            }
        } catch (e) {
            console.warn('Limpieza de inventario:', e && e.message);
        }
        return original(datos);
    };
})();

// ---------- 2) Herramienta manual ----------
const limpNum = (n) => {
    if (n === 0) return '0';
    if (Math.abs(n) < 0.0001) return '≈ 0';
    return new Intl.NumberFormat('de-DE', { maximumFractionDigits: 4 }).format(n);
};

function limpiarSaldosEnCero() {
    if (typeof firebase !== 'undefined' && !firebase.auth().currentUser) {
        alert('Debes iniciar sesión como administrador para limpiar el inventario.');
        return;
    }
    const prueba = normalizarInventario(db, true);
    if (prueba.eliminados.length === 0 && prueba.redondeados === 0) {
        alert('✅ No hay saldos en cero ni decimales de más. El inventario está limpio.');
        return;
    }

    let texto = '';
    if (prueba.eliminados.length > 0) {
        const lista = prueba.eliminados.slice(0, 15).map(e => {
            const nombre = (typeof maestroProductos !== 'undefined' && maestroProductos[e.pp] && maestroProductos[e.pp].nombre) ? ` (${maestroProductos[e.pp].nombre.slice(0, 40)})` : '';
            return `• ${e.ubi} · PP ${e.pp}${nombre}: ${limpNum(e.kg)} kg · ${limpNum(e.bultos)} un.`;
        });
        if (prueba.eliminados.length > 15) lista.push(`… y ${prueba.eliminados.length - 15} más`);
        texto += `Se eliminarán ${prueba.eliminados.length} PP con menos de 0,5 kg (en la práctica, en cero):\n\n${lista.join('\n')}`;
    }
    if (prueba.redondeados > 0) texto += `${texto ? '\n\n' : ''}Además se ajustarán a 2 decimales ${prueba.redondeados} valor(es) con decimales de más.`;
    texto += '\n\n¿Continuar?';
    if (!confirm(texto)) return;

    const r = normalizarInventario(db);
    dbRef.update({ inventario: db }).then(() => {
        if (typeof notificar === 'function') notificar(`Limpieza lista: ${r.eliminados.length} PP en cero eliminadas, ${r.redondeados} valores ajustados`, 'success');
        if (typeof render === 'function') render();
    }).catch(e => {
        console.error('Limpieza de inventario:', e);
        alert('❌ No se pudo guardar la limpieza. Revisa la conexión e inténtalo de nuevo.');
    });
}
