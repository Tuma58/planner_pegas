export const ROLE_LABELS = {
  admin: 'Администратор',
  logist: 'Логист',
  // Подписи ролей по структуре СТ (решение руководителя 05.11); коды
  // прежние — на них права, адресаты уведомлений и отметки задач.
  resource: 'Эксплуатация (учёт)',
  dispatcher: 'Диспетчер-логист (контроль)',
  sales: 'Планирование',
  accountant: 'Бухгалтерия',
  manager: 'Руководитель',
  mechanic: 'Механик',
  // Охранник-парковщик (журнал КПП стоянки, 07.11): пост на базе в Пензе.
  guard: 'Охранник-парковщик',
  // Контролёр техсостояния (экран «Выпуск», 07.11): техконтроль перед
  // выпуском, «В ремонт» при неисправности.
  techctl: 'Контролёр техсостояния',
  // Отчёты с ценами руководителям отделов (решение руководителя 07.11):
  // только чтение отчётов; деньги рабочих экранов — по уровню набора.
  reports: 'Отчёты (чтение, с ценами)',
  // Специалист БДД (чек-лист 07.11): журнал безопасности движения.
  safety: 'Безопасность движения'
};

const ALL = [
  'planner:read', 'trips:write', 'trip-status:write', 'orders:write',
  'fleet:write', 'payments:write', 'reports:read', 'customers:read',
  'settings:write', 'users:write', 'integration:write', 'audit:read',
  'shifts:write', 'staff:write', 'expenses:write', 'gate:write', 'release:write', 'safety:write'
];

export const ROLE_PERMISSIONS = {
  admin: ALL,
  logist: ['planner:read', 'trips:write', 'orders:read', 'customers:read'],
  resource: ['planner:read', 'fleet:write', 'customers:read', 'release:write'],
  dispatcher: ['planner:read', 'trip-status:write', 'customers:read'],
  sales: ['planner:read', 'orders:write', 'customers:read'],
  // Учёт затрат: доступ ПЕРСОНАЛЬНЫЙ (решение 03.11 «пока только у
  // меня») — право expenses:write лишь у admin (через ALL), остальных
  // впускает список логинов в настройке (expensesAccess, expenses.mjs).
  accountant: ['planner:read', 'payments:write', 'customers:read'],
  // График смен сотрудников ведёт руководитель (и админ через ALL).
  // staff:write — справочник сотрудников («Сотрудники»): карточки,
  // приём/увольнение, графики смен (решение руководителя 07.10).
  manager: ['planner:read', 'reports:read', 'customers:read', 'shifts:write', 'staff:write'],
  // Механик (блок «Ремзона», старт 14.09.2026): видит парк и ведёт
  // недоступности — заезды в ремонт/ТО, их причины и закрытие.
  mechanic: ['planner:read', 'fleet:write'],
  // КПП (07.11): въезд/выезд в журнале — факт рейса НЕ ставит, только
  // подсказывает диспетчеру (решение руководителя).
  guard: ['gate:write'],
  // «Выпуск» (П2, 07.11): отметка техконтроля в путевой лист и «В ремонт».
  techctl: ['release:write'],
  safety: ['safety:write'],
  reports: ['reports:read']
};

export function permissionsFor(role) {
  return ROLE_PERMISSIONS[role] || [];
}

// Роли пользователя: JSON-массив в user.roles (мульти-роли) с фолбэком на user.role.
export function rolesOf(user) {
  if (user?.roles) {
    try {
      const parsed = Array.isArray(user.roles) ? user.roles : JSON.parse(user.roles);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch { /* некорректный JSON — используем одиночную роль */ }
  }
  return user?.role ? [user.role] : [];
}

// Объединение прав всех ролей пользователя.
export function permissionsForRoles(roles) {
  return [...new Set(roles.flatMap(role => permissionsFor(role)))];
}

export function roleLabelsFor(roles) {
  return roles.map(role => ROLE_LABELS[role] || role).join(' + ');
}

// Гостевой режим (users.guest): сотрудник видит всё по своим ролям, но любые
// права на запись отсекаются — остаются только «…:read». Включает админ.
// Перенос по отделам (10.11): право «Выпуск» у роли resource — новое,
// оно действует только у людей с набором ролей (включённый отдел). Учётки
// прода без набора живут по-старому — без нового экрана «Выпуск».
const SET_ONLY = { 'release:write': ['resource'] };
const hasSets = user => {
  try { const sets = JSON.parse(user?.role_sets || '[]'); return Array.isArray(sets) && sets.length > 0; } catch { return false; }
};

// Персональное исключение только для логистического Ганта. Логин можно
// переиспользовать, поэтому проверяем неизменяемые идентификаторы учёток.
const logisticsGanttEditors = new Set([
  'ca9847d9-2330-405b-9115-4c7f313bc6e8',
  '803e8556-b71d-431e-9950-e36b19be8e6a'
]);

export function effectivePermissions(user) {
  const roles = rolesOf(user);
  let all = permissionsForRoles(roles);
  if (!hasSets(user)) {
    all = all.filter(permission => !SET_ONLY[permission]
      || roles.some(role => permissionsFor(role).includes(permission) && !SET_ONLY[permission].includes(role)));
  }
  if (user?.active && !user.deleted_at && roles.includes('logist') && logisticsGanttEditors.has(user.id)) {
    all.push('resource-gantt:write');
  }
  return Number(user?.guest) ? all.filter(permission => permission.endsWith(':read')) : all;
}

export function hasPermission(user, permission) {
  return Boolean(user?.active && effectivePermissions(user).includes(permission));
}

// Назначение рейсов остаётся у логиста. Полномочия отдельной роли
// эксплуатации или администратора при совмещении сохраняются.
export function logisticsFleetViewer(user) {
  return rolesOf(user).includes('logist') && !hasPermission(user, 'fleet:write');
}

export function canCreateDisposition(user, body) {
  return hasPermission(user, 'fleet:write') || hasPermission(user, 'resource-gantt:write') ||
    (hasPermission(user, 'trip-status:write') &&
      (!logisticsFleetViewer(user) || (body?.kind === 'repair' && body.purpose === 'поломка на линии')));
}
