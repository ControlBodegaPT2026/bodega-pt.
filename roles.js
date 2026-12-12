// ====================================================================
// 👤 ACCESO RESTRINGIDO PARA USUARIOS INVITADOS
//
// Los usuarios de la lista ACCESO_RESTRINGIDO.usuarios entran como administradores, pero NO ven ni pueden
// usar las opciones de ocultar/bloquear. Ojo: esto controla lo que se VE y se puede tocar en la pantalla.
// Lo que se puede GUARDAR lo decide Firebase con las reglas de seguridad (ahí está el bloqueo real).
//
// Depende de app.js: activarModoAdministrador, firebase, DOMINIO_USUARIOS
// Cargar este archivo AL FINAL, después de todos los demás scripts.
// ====================================================================

const ACCESO_RESTRINGIDO = {
    // Correos (usuario + dominio interno) con acceso restringido
    usuarios: ['invitado2@' + (typeof DOMINIO_USUARIOS !== 'undefined' ? DOMINIO_USUARIOS : 'bodegapt.example.com')],

    // Lo que se oculta en pantalla: ingresar, retirar, deshacer + historial, movimiento interno, capacidades,
    // limpiar saldos, maestro PP, exportar, backup, restaurar y uso del sistema
    ocultar: [
        'tarjeta-ingreso', 'tarjeta-salida', 'panel-historial-contenedor',
        'btn-movimiento-interno', 'btn-capacidades-menu', 'btn-limpieza-menu', 'btn-gestion-maestro-menu',
        'btn-exportar-menu', 'btn-backup-menu', 'btn-restaurar-menu', 'btn-uso-menu'
    ],

    // Funciones que además se bloquean por si alguien las llama de otra forma
    bloquear: [
        'accion', 'deshacer', 'abrirModalMovimiento', 'ejecutarMovimientoInterno',
        'abrirModalCapacidades', 'guardarCapacidades', 'abrirModalGestionMaestro',
        'limpiarSaldosEnCero', 'exportarExcel', 'crearBackup', 'restaurarBackup', 'abrirModalUso'
    ]
};

function usuarioRestringido() {
    try {
        const u = firebase.auth().currentUser;
        return !!u && ACCESO_RESTRINGIDO.usuarios.includes(String(u.email || '').toLowerCase());
    } catch (e) {
        return false;
    }
}

function aplicarAccesoRestringido() {
    if (!usuarioRestringido()) return;
    ACCESO_RESTRINGIDO.ocultar.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.setProperty('display', 'none', 'important');
    });
    // Sin las tarjetas de ingreso y retiro, la grilla de arriba se acomoda como en la vista de operador
    const grilla = document.querySelector('.top-grid');
    if (grilla) grilla.style.setProperty('grid-template-columns', window.screen.width <= 600 ? '1fr' : '1fr 1fr', 'important');
}

// Cada vez que el sistema decide qué mostrar (al iniciar o cerrar sesión), se aplican las restricciones
(function () {
    if (typeof activarModoAdministrador !== 'function') return;
    const original = activarModoAdministrador;
    activarModoAdministrador = function (esAdmin) {
        const r = original.apply(this, arguments);
        if (esAdmin) aplicarAccesoRestringido();
        return r;
    };
})();

// Bloqueo de las funciones (refuerzo: los botones ya están ocultos)
ACCESO_RESTRINGIDO.bloquear.forEach(nombre => {
    const original = window[nombre];
    if (typeof original !== 'function') return;
    window[nombre] = function () {
        if (usuarioRestringido()) {
            alert('Tu usuario no tiene permiso para esta acción.');
            return;
        }
        return original.apply(this, arguments);
    };
});
