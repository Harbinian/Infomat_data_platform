CREATE TABLE portal_catalog (
  portal_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  catalog_version CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  CONSTRAINT valid_digest CHECK (catalog_version REGEXP '^[0-9a-f]{64}$')
) ENGINE=InnoDB;
-- migrate:split
INSERT INTO portal_catalog (portal_id, catalog_version) VALUES (:portalId, :catalogVersion);
