# Schema Candidates

These queries inspect metadata, not application rows. Their results are review
candidates, never automatic migration instructions.

## Tables Without Primary Keys

```sql
SELECT
    namespace.nspname AS schema_name,
    relation.relname AS table_name,
    pg_size_pretty(pg_total_relation_size(relation.oid)) AS total_size
FROM pg_class AS relation
INNER JOIN pg_namespace AS namespace
    ON namespace.oid = relation.relnamespace
WHERE
    relation.relkind = 'r'
    AND namespace.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    AND NOT EXISTS (
        SELECT 1
        FROM pg_constraint AS constraint_definition
        WHERE
            constraint_definition.conrelid = relation.oid
            AND constraint_definition.contype = 'p'
    )
ORDER BY pg_total_relation_size(relation.oid) DESC;
```

Some tables intentionally have no primary key. Check application semantics,
replica identity, and migration impact before recommending one.

## Partial-Index Review Candidates

```sql
SELECT
    statistics.schemaname,
    statistics.tablename,
    statistics.attname,
    statistics.null_frac,
    statistics.n_distinct,
    statistics.avg_width
FROM pg_stats AS statistics
WHERE
    statistics.schemaname NOT IN ('pg_catalog', 'information_schema')
    AND statistics.null_frac > 0.5
ORDER BY statistics.null_frac DESC, statistics.avg_width DESC
LIMIT 50;
```

A high null fraction alone does not justify a partial index. Confirm the query
predicate, selectivity, write overhead, existing indexes, and workload history.

## Missing Foreign-Key Index Candidates

```sql
WITH foreign_keys AS (
    SELECT
        constraint_definition.oid AS constraint_oid,
        namespace.nspname AS schema_name,
        table_relation.relname AS table_name,
        constraint_definition.conname AS constraint_name,
        constraint_definition.conrelid AS table_oid,
        constraint_definition.conkey AS foreign_key_columns,
        table_relation.reltuples::bigint AS estimated_rows
    FROM pg_constraint AS constraint_definition
    INNER JOIN pg_class AS table_relation
        ON constraint_definition.conrelid = table_relation.oid
    INNER JOIN pg_namespace AS namespace
        ON table_relation.relnamespace = namespace.oid
    WHERE constraint_definition.contype = 'f'
)

SELECT
    foreign_keys.schema_name,
    foreign_keys.table_name,
    foreign_keys.constraint_name,
    foreign_keys.estimated_rows,
    pg_get_constraintdef(foreign_keys.constraint_oid) AS constraint_definition
FROM foreign_keys
WHERE NOT EXISTS (
    SELECT 1
    FROM pg_index AS index_definition
    INNER JOIN pg_class AS index_relation
        ON index_definition.indexrelid = index_relation.oid
    INNER JOIN pg_am AS access_method
        ON index_relation.relam = access_method.oid
    WHERE
        index_definition.indrelid = foreign_keys.table_oid
        AND index_definition.indisvalid
        AND index_definition.indisready
        AND index_definition.indpred IS NULL
        AND access_method.amname = 'btree'
        AND index_definition.indnkeyatts
            >= array_length(foreign_keys.foreign_key_columns, 1)
        AND array(
            SELECT
                -- indkey is 0-based after the cast to smallint[].
                (index_definition.indkey::smallint[])[positions.position - 1]
            FROM generate_subscripts(
                foreign_keys.foreign_key_columns, 1
            ) AS positions (position)
            ORDER BY positions.position
        ) = foreign_keys.foreign_key_columns
);
```

A row is a foreign key with no valid, ready, non-partial B-tree index that
leads with the foreign-key columns in constraint order. An index on the same
columns in a different order still appears. `estimated_rows` is the planner
statistic and can be stale. Confirm query plans and the lock taken by index
creation before adding an index.

## Index Usage Candidates

```sql
SELECT
    index_stats.schemaname,
    index_stats.relname AS table_name,
    index_stats.indexrelname AS index_name,
    index_stats.idx_scan,
    index_stats.idx_tup_read,
    index_stats.idx_tup_fetch,
    pg_size_pretty(pg_relation_size(index_stats.indexrelid)) AS index_size
FROM pg_stat_user_indexes AS index_stats
ORDER BY index_stats.idx_scan ASC, pg_relation_size(index_stats.indexrelid) DESC
LIMIT 50;
```

Low scan counts are not removal instructions. Review constraints, replica
identity, statistics-reset time, write overhead, and workload coverage first.

## Duplicate Index Candidates

```sql
WITH index_signatures AS (
    SELECT
        namespace.nspname AS schema_name,
        table_relation.relname AS table_name,
        index_relation.relname AS index_name,
        pg_get_indexdef(index_relation.oid) AS index_definition,
        format(
            '%s|%s|%s|%s|%s|%s',
            index_catalog.indkey,
            index_catalog.indclass,
            index_catalog.indcollation,
            index_catalog.indoption,
            coalesce(
                pg_get_expr(index_catalog.indexprs, index_catalog.indrelid),
                ''
            ),
            coalesce(
                pg_get_expr(index_catalog.indpred, index_catalog.indrelid),
                ''
            )
        ) AS index_signature
    FROM pg_index AS index_catalog
    INNER JOIN pg_class AS index_relation
        ON index_catalog.indexrelid = index_relation.oid
    INNER JOIN pg_class AS table_relation
        ON index_catalog.indrelid = table_relation.oid
    INNER JOIN pg_namespace AS namespace
        ON table_relation.relnamespace = namespace.oid
    WHERE
        index_catalog.indisvalid
        AND index_catalog.indisready
        AND NOT index_catalog.indisprimary
        AND NOT index_catalog.indisunique
        AND NOT EXISTS (
            SELECT 1
            FROM pg_constraint AS constraint_definition
            WHERE constraint_definition.conindid = index_relation.oid
        )
)

SELECT
    schema_name,
    table_name,
    index_signature,
    array_agg(index_name ORDER BY index_name) AS index_names,
    array_agg(index_definition ORDER BY index_name) AS index_definitions,
    count(*) AS duplicate_count
FROM index_signatures
GROUP BY schema_name, table_name, index_signature
HAVING count(*) > 1;
```

The signature is the columns, operator class, collation, sort options,
expression, and predicate. Primary keys, unique indexes, and indexes that back
a constraint are excluded. Review replica identity and workload coverage before
dropping either copy.
