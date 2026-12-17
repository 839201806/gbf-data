-- gbf-data 示例查询 / example queries
-- 用法 / usage:  sqlite3 db/gbf.db < queries.sql

.print '\n== 1. 火属性 SSR 角色，按最大 HP 排序 =='
SELECT name, max_hp, max_atk, base_da, base_ta
FROM v_characters
WHERE element = 'Fire' AND rarity = 'SSR'
ORDER BY max_hp DESC
LIMIT 10;

.print '\n== 2. SSR 武器满破攻击力 Top 20 =='
SELECT name, element, type, max_atk, max_hp
FROM v_weapons
WHERE rarity = 'SSR'
ORDER BY max_atk DESC
LIMIT 20;

.print '\n== 3. 某角色的全部技能（含已清洗描述） =='
SELECT s.name, s.cooldown, s.description_clean
FROM character_skills s
JOIN characters c ON c.id = s.character_id
WHERE c.name = 'Agielba'
ORDER BY CAST(s.sort_order AS INTEGER);

.print '\n== 4. 血量最高的敌人 =='
SELECT name, lvl, hp
FROM v_enemies
WHERE hp IS NOT NULL
ORDER BY hp DESC
LIMIT 10;

.print '\n== 5. 各属性 SSR 角色数量 =='
SELECT element, COUNT(*) AS n
FROM v_characters
WHERE rarity = 'SSR'
GROUP BY element
ORDER BY n DESC;

.print '\n== 6. 把美术别名解析成真实文件 =='
SELECT alias, file, url
FROM file_refs
WHERE alias LIKE 'Agielba%';

.print '\n== 7. 立绘尚未下载的角色 =='
SELECT c.name, i.name
FROM v_character_art c
JOIN images i ON i.name = c.art1_file
WHERE i.local_path IS NULL
LIMIT 20;

.print '\n== 8. 某武器的技能数值 =='
SELECT w.name AS weapon, ws.name AS skill, ws.lvl, ws.text_clean
FROM weapons w
JOIN weapon_skills ws ON ws.weapon_id = w.id
WHERE w.name = 'Hraesvelgr';

.print '\n== 9. 召唤石数值与加护 =='
SELECT name, rarity, element, max_atk, max_hp, aura1, aura2
FROM v_summons
WHERE rarity = 'SSR'
ORDER BY max_atk DESC
LIMIT 10;

.print '\n== 10. 文件库按类型统计 =='
SELECT mime, COUNT(*) AS files, ROUND(SUM(size) / 1e9, 2) AS gb
FROM images
GROUP BY mime
ORDER BY files DESC;
