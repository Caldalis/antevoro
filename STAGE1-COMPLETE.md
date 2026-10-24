# Stage 1: Local Cold-Start — ✅ COMPLETE

**Commit:** c5adee6  
**Fecha:** 2026-10-24  
**Estado:** Daemon funcional, primera wake exitosa

## Arquitectura Implementada

### 1. Store Layer (SQLite + Repository)
- **Archivo:** `src/store/repo.ts` (328 líneas)
- **Schema:** 7 tablas (goals, triggers, signals, snapshots, wakes, decisions, reports)
- **Patrón:** Repository con serialización JSON para tipos complejos
- **WAL mode:** Habilitado para concurrencia

### 2. Daemon Core
- **Archivo:** `src/daemon/tick.ts` (193 líneas)
- **Loop:** 30 segundos, basado en setTimeout
- **Flujo:** signal collection → trigger matching → guard → digest → chief wake
- **Estado:** lastWakeTs para calcular idle time

### 3. Signal Infrastructure
- **Bus:** `src/daemon/bus.ts` - patrón emit/subscribe
- **Clock Source:** `src/daemon/sources/clock.ts` - tick cada 60s
- **Persistencia:** Todos los signals se graban en DB antes de matching

### 4. Trigger Matching
- **Archivo:** `src/daemon/triggers.ts` (228 líneas)
- **When types:** 6 tipos (at, every, cron, signal, state, script)
- **Cooldown:** Respeta minInterval entre fires
- **Coalesce:** Agrupa por deliver target (chief/goal:X)
- **Salience:** Urgente (3) → Normal (2) → Background (1, 0)

### 5. Guard System
- **Archivo:** `src/daemon/guard.ts` (72 líneas)
- **Constraints:** Token budget, fire frequency, attention state
- **Verdicts:** Pass / Defer(until) / Drop(why)
- **Budget:** 1M tokens/día, 5M tokens/mes

### 6. Digest Rendering
- **Archivo:** `src/daemon/digest.ts` (127 líneas)
- **Output:** 15 líneas de estado para chief input
- **Secciones:** Triggers, recent signals, goals, inbox, workspace, guard
- **Funciones derivadas:** attention state, idle minutes desde último wake

### 7. Chief Wake (Codex Exec)
- **Archivo:** `src/daemon/chief.ts` (86 líneas)
- **Método:** `codex exec` con stdin/stdout (no socket RPC)
- **Charter:** Cargado desde `~/.antevoro/memory/charter.md`
- **Schema:** decision-set.schema.json adjunto en prompt
- **Salida:** JSON con DecisionSet parseado del archivo `-o`
- **Medición:** tokens y duration_ms grabados en wakes table

### 8. Decision Executor
- **Archivo:** `src/daemon/executor.ts` (373 líneas)
- **No-side-effect decisions:** memory.patch, signal.emit, goal.upsert, trigger.upsert
- **memory.patch:** Lee/escribe world.md, known.md con diff aplicado
- **signal.emit:** Emite señales al bus para próximos ticks
- **Validación:** Rechaza decisiones con side-effects o sin permisos

### 9. Initialization
- **Archivo:** `src/daemon/init.ts` (61 líneas)
- **Auto-setup:** Crea `~/.antevoro/` tree en primer start
- **Templates:** config.toml, charter.md, world.md, known.md
- **Schema:** Copia decision-set.schema.json a memory/

### 10. CLI Entry
- **Archivo:** `src/cli/index.ts` (68 líneas)
- **Comando:** `antevoro daemon start`
- **Runtime:** Node 24+ con `--experimental-strip-types`
- **Signals:** SIGTERM/SIGINT para graceful shutdown

## Primera Wake Exitosa

**Wake ID:** wake-1792827123931  
**Timestamp:** 2026-10-24T07:32:03.923Z  
**Trigger:** test-clock-wake (clock:tick signal)  
**Tokens:** 107,330  
**Duration:** 42.6 segundos  

**Decisión ejecutada:**
```json
{
  "kind": "sleep",
  "why": "当前处于零显著度的测试时钟唤醒，既没有目标、待处理收件箱，也没有用户指令；先不消耗预算，等真实信号或用户目标。"
}
```

**Self-note:**
> "先等真实工作信号；若下次唤醒仍只有测试 tick，再睡。"

**Outcome:** executed 1, rejected 0

## Estadísticas de Código

- **Líneas TypeScript:** ~2,200 líneas
- **Archivos core:** 11 archivos
- **Commits Stage 1:** 10 commits
- **Dependencies:** better-sqlite3@13.0.3, @types/better-sqlite3@9.6.0

## Verificación End-to-End

✅ Daemon inicia y crea estructura ~/.antevoro  
✅ Clock source emite tick cada 60s  
✅ TriggerMatcher detecta test-clock-wake  
✅ Guard permite wake (no constraints violated)  
✅ Digest renderizado correctamente  
✅ Codex exec ejecuta sin errores  
✅ DecisionSet parseado desde JSON output  
✅ Executor ejecuta decisión "sleep"  
✅ Wake grabado en DB con tokens y duration  
✅ Trigger fire count incrementado  
✅ Cooldown respetado en segundo tick  

## Diferencias vs Diseño Original

### ✅ Implementado según spec
- Store schema completo
- Trigger matching 6 tipos
- Guard constraints
- Digest rendering
- Decision executor para no-side-effects

### ⚡ Cambio: Codex Exec en lugar de Socket RPC
**Razón:** Socket protocol requería handshake complejo; `codex exec` es más simple y alineado con experimentos Step 0.

**Trade-off:**
- ✅ Más simple, sin gestión de daemon
- ✅ Cada wake es proceso aislado (mejor fault isolation)
- ❌ ~2s startup overhead por wake (aceptable para 30s tick interval)

### 📋 Pendiente para Stage 2
- [ ] Hand execution framework (5 modos)
- [ ] Worktree management
- [ ] Adversary verification
- [ ] FS watcher signal source
- [ ] Git hooks signal source
- [ ] Script-based triggers (eval JS conditions)
- [ ] Attention tracking (user idle detection)

## Próximos Pasos

**Opción A: Refinar Stage 1**
- Agregar script trigger evaluation
- Implementar attention tracking real
- Agregar más signal sources (fs, git)

**Opción B: Stage 2 (Hand Framework)**
- Worktree creation/cleanup
- Hand modes: explore, prepare, verify, speculate, sidecar
- Report collection y findings parsing
- Adversary verification loop

**Opción C: Real-world Bootstrap**
- Definir primer goal real (ej: "mantener antevoro docs actualizados")
- Crear triggers para ese goal
- Observar comportamiento en workload real

## Conclusión

Stage 1 **completo y funcional**. El daemon puede:
- Detectar señales (clock ticks)
- Matching triggers contra esas señales
- Validar constraints antes de despertar chief
- Llamar a LLM para decisiones
- Ejecutar decisiones sin side-effects
- Persistir todo el estado en SQLite

**Próximo milestone:** Elegir entre refinar Stage 1 o avanzar a Stage 2 (Hand framework).
