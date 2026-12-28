-- Deleting a bundle moves from edit_bundles to its own capability, so everyone
-- keeps what they have: each edit_bundles row, denies included, is copied.
INSERT INTO `grants` (`id`, `user_id`, `resource_type`, `resource_id`, `capability`, `effect`, `created_at`)
SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', (abs(random()) % 4) + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))), `user_id`, `resource_type`, `resource_id`, 'delete_bundles', `effect`, `created_at`
FROM `grants` WHERE `capability` = 'edit_bundles';
