export const ROAD_ACCESS_CLASS_SQL = `CASE
  WHEN tags->>'foot' IN ('no', 'private')
    THEN 'blocked'

  WHEN tags->>'foot' IN ('yes', 'designated')
       AND tags->>'access' IN ('no', 'private', 'restricted')
    THEN 'ambiguous'

  WHEN tags->>'access' IN ('no', 'private', 'restricted')
    THEN 'blocked'

  WHEN tags->>'foot' IN ('yes', 'designated')
    THEN 'explicit'

  WHEN highway IN ('footway', 'pedestrian', 'steps', 'path')
    THEN 'likely'

  ELSE 'uncertain'
END`;

export const PARKING_AISLE_ACCESS_FILTER_SQL = `NOT (
  e.highway = 'service'
  AND e.tags->>'service' = 'parking_aisle'
  AND e.access_class IS DISTINCT FROM 'explicit'
)`;
