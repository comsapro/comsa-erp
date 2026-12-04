-- Historico de ventas: solo administradores.
INSERT INTO "permissions" ("id", "module", "action", "code", "description")
VALUES (concat('perm_', md5(random()::text || clock_timestamp()::text), '_salhist'), 'sales', 'view_history', 'sales.view_history', 'Ver historico de ventas')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
CROSS JOIN "permissions" p
WHERE r."name" = 'Administrador' AND p."code" = 'sales.view_history'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
