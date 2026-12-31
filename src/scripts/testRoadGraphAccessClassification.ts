import { strict as assert } from "node:assert";
import { pgPool } from "../db/pg";
import {
  PARKING_AISLE_ACCESS_FILTER_SQL,
  ROAD_ACCESS_CLASS_SQL,
} from "../services/roadGraphAccessClassification";

const cases = [
  {
    name: "foot yes",
    tags: { highway: "service", service: "parking_aisle", foot: "yes" },
    expectedAccessClass: "explicit",
    expectedUsable: true,
  },
  {
    name: "foot designated",
    tags: {
      highway: "service",
      service: "parking_aisle",
      foot: "designated",
    },
    expectedAccessClass: "explicit",
    expectedUsable: true,
  },
  {
    name: "foot private",
    tags: {
      highway: "service",
      service: "parking_aisle",
      foot: "private",
    },
    expectedAccessClass: "blocked",
    expectedUsable: false,
  },
  {
    name: "foot no",
    tags: { highway: "service", service: "parking_aisle", foot: "no" },
    expectedAccessClass: "blocked",
    expectedUsable: false,
  },
  {
    name: "access no",
    tags: {
      highway: "service",
      service: "parking_aisle",
      access: "no",
    },
    expectedAccessClass: "blocked",
    expectedUsable: false,
  },
  {
    name: "access private",
    tags: {
      highway: "service",
      service: "parking_aisle",
      access: "private",
    },
    expectedAccessClass: "blocked",
    expectedUsable: false,
  },
  {
    name: "access private and foot yes",
    tags: {
      highway: "service",
      service: "parking_aisle",
      access: "private",
      foot: "yes",
    },
    expectedAccessClass: "ambiguous",
    expectedUsable: false,
  },
  {
    name: "no foot tag",
    tags: { highway: "service", service: "parking_aisle" },
    expectedAccessClass: "uncertain",
    expectedUsable: false,
  },
  {
    name: "vehicle permission is not foot permission",
    tags: {
      highway: "service",
      service: "parking_aisle",
      vehicle: "yes",
      motor_vehicle: "yes",
    },
    expectedAccessClass: "uncertain",
    expectedUsable: false,
  },
];

const sqlCases = cases.map((testCase) => ({
  name: testCase.name,
  highway: testCase.tags.highway,
  tags: testCase.tags,
  expected_access_class: testCase.expectedAccessClass,
  expected_usable: testCase.expectedUsable,
}));

async function main(): Promise<void> {
  try {
    const result = await pgPool.query<{
      name: string;
      expected_access_class: string;
      expected_usable: boolean;
      access_class: string;
      usable: boolean;
    }>(
      `WITH cases AS (
         SELECT *
         FROM jsonb_to_recordset($1::jsonb) AS item(
           name text,
           highway text,
           tags jsonb,
           expected_access_class text,
           expected_usable boolean
         )
       ),
       classified AS (
         SELECT
           name,
           tags,
           highway,
           expected_access_class,
           expected_usable,
           ${ROAD_ACCESS_CLASS_SQL} AS access_class
         FROM cases
       )
       SELECT
         e.name,
         e.expected_access_class,
         e.expected_usable,
         e.access_class,
         ${PARKING_AISLE_ACCESS_FILTER_SQL} AS usable
       FROM classified e
       ORDER BY e.name`,
      [JSON.stringify(sqlCases)]
    );

    assert.equal(result.rows.length, cases.length);
    for (const row of result.rows) {
      assert.equal(
        row.access_class,
        row.expected_access_class,
        `${row.name}: unexpected access_class`
      );
      assert.equal(
        row.usable,
        row.expected_usable,
        `${row.name}: unexpected parking aisle eligibility`
      );
    }

    console.log(`Road access classification cases passed: ${result.rows.length}`);
  } finally {
    await pgPool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
