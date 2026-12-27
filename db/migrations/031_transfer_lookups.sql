-- The transfer form shows the recipient's full name and photo, so finding NEW people is counted per sender and hour.
-- In the database, because the site runs several instances and restarts often. Only counts, never whom they looked up.
CREATE TABLE transfer_lookups (
  uid  text        NOT NULL,
  hour timestamptz NOT NULL,
  n    integer     NOT NULL CHECK (n > 0),
  PRIMARY KEY (uid, hour)
);
