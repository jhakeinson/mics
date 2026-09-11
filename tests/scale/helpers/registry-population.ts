import { sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { residentCodeCounters, residents } from "@/db/schema";
import { uuidV7 } from "@/lib/utils/uuid";
import { formatResidentCode } from "@/modules/residents/resident-code";
import {
  normalizePhone,
  normalizeResidentName,
} from "@/modules/residents/normalization";

/**
 * A municipality's worth of residents, written so the planner has something
 * real to plan against (#80, PRD §82, §83).
 *
 * §83's last line is the whole reason this file exists: "final indexing should
 * be validated with production-like data and PostgreSQL query plans". Neither
 * half works on the integration suite's seven-row roster. Seven rows are a
 * sequential scan whatever the indexes say — the planner is right to read them
 * all — so a plan measured there says nothing about a plan at §82's scale, and
 * a timing measured there says nothing at all.
 *
 * **Production-like means varied, not merely numerous.** Ten thousand copies
 * of one name would leave `residents_normalized_name_trgm_idx` with a single
 * distinct value to index: every search would match everything or nothing, the
 * planner's statistics would show one value in the column, and a bitmap scan
 * that returned every row would be indistinguishable from the sequential scan
 * this ticket exists to catch. So the names, the dates of birth, the addresses
 * and the barangays below are drawn from pools that multiply out to far more
 * combinations than there are rows, and the distributions are the registry's
 * own — most residents active, most adults, a minority with a mobile number.
 *
 * **Deterministic**, from a seeded generator rather than `Math.random`: a
 * measurement that cannot be repeated is not a measurement. The same seed
 * gives the same ten thousand residents on every machine, so a plan that
 * changed changed because the query or the schema changed.
 *
 * Written straight to the table rather than through `POST /api/residents`, for
 * the reason `tests/integration/resident-list.test.ts` gives about its own
 * fixtures and one more: ten thousand registrations would serialise on
 * `resident_code_counters`' row lock (ADR-0019) and take minutes to prove
 * nothing this file is about. The codes are allocated here in the same
 * sequence the allocator would have produced, and the counter is advanced past
 * them so a registration after a population still gets an unused code.
 */

/**
 * §82's "tens of thousands", at the low end — the size this proof measures at.
 *
 * Not hundreds of thousands, which §82 also names, and the difference is what
 * the check is for rather than a compromise. A plan that has gone to a
 * sequential scan is visible at ten thousand rows and costs a few seconds to
 * seed; the same finding at three hundred thousand costs minutes on every run
 * and says the same thing. The budget in
 * `tests/scale/resident-registry-scale.test.ts` is read the same way: it is
 * the shape of the plan that scales, and the shape is what the assertions
 * name.
 */
export const SCALE_RESIDENT_COUNT = 10_000;

/**
 * Rows written per `INSERT`.
 *
 * Bounded by PostgreSQL's 65535 bind parameters per statement rather than by
 * taste: a resident is a little over twenty columns, so five hundred rows is
 * around eleven thousand parameters — comfortably inside the limit, and few
 * enough statements that the population is a few seconds rather than a
 * progress bar.
 */
const BATCH_SIZE = 500;

/**
 * `mulberry32`, which is as much generator as a fixture needs.
 *
 * The requirement is repeatability and a flat distribution, not cryptographic
 * quality: these numbers choose a surname and a birthday. Inlined rather than
 * taken as a dependency because it is four lines and a dependency for four
 * lines is a dependency to keep.
 */
function generator(seed: number): () => number {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let drawn = Math.imul(state ^ (state >>> 15), 1 | state);
    drawn = (drawn + Math.imul(drawn ^ (drawn >>> 7), 61 | drawn)) ^ drawn;

    return ((drawn ^ (drawn >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Philippine given names, surnames and places, in the shapes ADR-0007's
 * normalization is about.
 *
 * The accents, the particles and the two-word surnames are deliberate: `Peña`,
 * `Dela Cruz` and `De los Santos` are what make the stored `normalized_name`
 * something other than a lowercased copy of the display name, and therefore
 * what makes a trigram index over it worth measuring. A pool of unaccented
 * single-token surnames would measure a different column.
 */
const FIRST_NAMES_FEMALE = [
  "Maria", "Ana", "Josefa", "Rosario", "Carmen", "Luzviminda", "Corazon",
  "Teresita", "Gloria", "Imelda", "Angelica", "Jocelyn", "Marilou", "Cristina",
  "Elena", "Nenita", "Rowena", "Lourdes", "Divina", "Aurora", "Precious",
  "Jasmine", "Kristine", "Bernadette", "Charmaine", "Liezl", "Michelle",
  "Analyn", "Rochelle", "Mylene",
] as const;

const FIRST_NAMES_MALE = [
  "Jose", "Juan", "Antonio", "Ricardo", "Roberto", "Eduardo", "Manuel",
  "Rodrigo", "Ferdinand", "Benigno", "Emilio", "Andres", "Gregorio", "Ramon",
  "Alfredo", "Danilo", "Rolando", "Ernesto", "Nestor", "Wilfredo", "Joel",
  "Mark", "Christian", "Jayson", "Reynaldo", "Arnel", "Noel", "Dexter",
  "Bonifacio", "Crisanto",
] as const;

const MIDDLE_NAMES = [
  "Santos", "Reyes", "Cruz", "Bautista", "Ocampo", "Garcia", "Mendoza",
  "Torres", "Domingo", "Castillo", "Flores", "Villanueva", "Ramos", "Aquino",
  "Navarro", "Salazar", "Alonzo", "Gatchalian", "Panganiban", "Magsaysay",
  "Rivera", "Espiritu", "Corpuz", "Fajardo", "Lacsamana",
] as const;

const LAST_NAMES = [
  "Dela Cruz", "De los Santos", "Peña", "Bautista", "Reyes", "Santos",
  "Mercado", "Villanueva", "Macapagal", "Buenaventura", "Dimaculangan",
  "Lumbang", "Sarmiento", "Tolentino", "Bituin", "Maglaya", "Pagkalinawan",
  "Quiambao", "Ramirez", "Salcedo", "Tabuena", "Umali", "Valdez", "Ybañez",
  "Zaragoza", "Abalos", "Benitez", "Carandang", "Dizon", "Escudero",
  "Fernandez", "Gonzales", "Hernandez", "Ilagan", "Jimenez", "Katigbak",
  "Laurel", "Marquez", "Nolasco", "Olivar", "Pascual", "Quirino", "Robredo",
  "Sotto", "Tañada", "Ungson", "Verzosa", "Wenceslao", "Yulo", "Zamora",
] as const;

/** Rare on purpose: a suffix is a real token ADR-0007 keeps, and most
 * residents do not have one. */
const SUFFIXES = ["Jr.", "Sr.", "III", "IV"] as const;

const STREETS = [
  "Rizal Street", "Bonifacio Avenue", "Mabini Street", "Del Pilar Street",
  "Luna Street", "Quezon Boulevard", "Aguinaldo Highway", "Burgos Street",
  "Lopez Jaena Street", "Katipunan Road", "Maharlika Highway", "Sampaguita Lane",
  "Ilang-Ilang Street", "Narra Street", "Acacia Drive", "Mahogany Street",
  "Camia Street", "Dahlia Street", "Everlasting Street", "Gumamela Street",
] as const;

const PUROKS = [
  "Purok 1", "Purok 2", "Purok 3", "Purok 4", "Purok 5", "Purok Masagana",
  "Purok Maligaya", "Sitio Ilaya", "Sitio Ibaba", "Sitio Bagong Buhay",
] as const;

const ADDITIONAL_ADDRESS = [
  "Near the barangay hall", "Beside the chapel", "Block 4 Lot 12",
  "Phase 2 Villa Esperanza", "Back of the public market",
] as const;

const CIVIL_STATUSES = [
  "SINGLE", "MARRIED", "MARRIED", "MARRIED", "WIDOWED", "SEPARATED",
  "ANNULLED", "DIVORCED",
] as const;

/** The registry's own calendar bounds for a date of birth: a hundred-year-old
 * resident and a newborn, so §40's three age groups are all populated and the
 * range scans the age-group filter compiles to have rows on both sides. */
const OLDEST_BIRTH_YEAR = 1926;

/**
 * The day this population is drawn back from, and the day §40's thresholds are
 * read against when it is measured.
 *
 * Exported because the two have to be the *same* day and nothing else would
 * say so: the dates of birth below are this day minus an offset, and the
 * age-group filter the scale suite measures turns §40's thresholds into a
 * range of dates of birth against the day it is given. Two independent
 * spellings of it would still pass today and would silently stop selecting the
 * same residents the moment one of them moved.
 *
 * Fixed rather than `today`, so a population is the same ages on every run
 * instead of ageing with the calendar — the senior citizens of a barangay have
 * to be the same set of rows in June as in January for a measurement to be
 * comparable.
 */
export const SCALE_AS_OF = "2026-01-15";

function pick<T>(random: () => number, choices: readonly T[]): T {
  return choices[Math.floor(random() * choices.length)]!;
}

/** A day counted from the epoch, as the `YYYY-MM-DD` the column stores. UTC
 * throughout: these are calendar dates and not instants (see `date_of_birth`). */
function dayString(epochDay: number): string {
  return new Date(epochDay * 86_400_000).toISOString().slice(0, 10);
}

export type RegistryPopulation = {
  readonly municipalityId: string;
  readonly barangayIds: readonly string[];
  /** How many residents to write. Defaults to §82's `SCALE_RESIDENT_COUNT`. */
  readonly count?: number;
  /**
   * The generator's seed — the same population every run (see above).
   *
   * The one parameter with a reason to differ between calls: two populations
   * drawn from the same seed would be the same ten thousand people under two
   * municipalities, so the residents a tenant predicate is supposed to exclude
   * would be indistinguishable from the ones it keeps.
   */
  readonly seed?: number;
};

/**
 * Writes one population and leaves the table ready to be planned against.
 *
 * The `VACUUM ANALYZE` at the end is not tidying, and neither half of it is
 * optional. It is the step that turns a freshly bulk-loaded table into the
 * warm one a municipality actually reads from, and leaving either half out
 * measures a database nobody will ever run.
 *
 * **`ANALYZE`**, because PostgreSQL plans from statistics and a table that has
 * just been loaded has none until autovacuum notices — minutes away, and not
 * inside a test run. Without it the planner estimates from defaults and every
 * plan below is an accident.
 *
 * **`VACUUM`**, because of the GIN *pending list*, which is the more
 * interesting of the two and was measured rather than assumed (#80). A GIN
 * index does not insert into its tree on every row: `fastupdate` parks new
 * entries in an unordered pending list and folds them in later. A bulk load
 * therefore leaves `residents_normalized_name_trgm_idx` with thousands of
 * entries the index cannot answer from, every scan of it has to read the whole
 * list, and `gincostestimate` prices that in — so the planner **stops choosing
 * the trigram index at all** and answers §51's search by scanning the tenant
 * instead. Measured here at 15,000 residents: cost 935 and 23 ms with a
 * pending list, cost 632 and 4 ms once it is flushed, with the `BitmapOr` of
 * the two GIN indexes back in the plan. Nothing about the query changed.
 *
 * That is a real operational property of this schema and not a fixture
 * detail — it is what a Phase 7 bulk import or a restore from a dump leaves
 * behind, and it is silent: the searches simply become several times slower
 * and the plan no longer names the index anybody would look for. It is
 * recorded here because this is the file that has to do something about it,
 * and in `docs/runbooks/scale-proof.md` because an operator has to know it.
 */
export async function populateRegistry(
  db: SchemaDatabase,
  population: RegistryPopulation,
): Promise<void> {
  const {
    municipalityId,
    barangayIds,
    count = SCALE_RESIDENT_COUNT,
    seed = 0x5c41e,
  } = population;

  if (barangayIds.length === 0) {
    throw new Error("a population needs at least one barangay to file rows in");
  }

  const random = generator(seed);
  /*
    §44's merged flag is drawn from its own stream, and that is not a style
    choice (#91).

    Every field below comes off `random()` in a fixed order, so one extra draw
    per row inside that loop shifts the whole sequence and re-rolls the entire
    population — different names, different addresses, different barangays, a
    different set of rows for §51's term to match. The plans measured here would
    then differ from the recorded ones for a reason that has nothing to do with
    any query. A second generator, seeded off the first, leaves the population
    exactly the population #80 and #81 measured and only re-labels a few of its
    rows.
  */
  const mergedRandom = generator(seed ^ 0x9e3779b9);
  const today = Math.floor(Date.parse(`${SCALE_AS_OF}T00:00:00Z`) / 86_400_000);
  const oldest = Math.floor(
    Date.parse(`${OLDEST_BIRTH_YEAR}-01-01T00:00:00Z`) / 86_400_000,
  );
  const span = today - oldest;

  /*
    The survivor a merged row points at (#96).

    `residents_merged_into_id_status` makes the pointer and the status one
    fact, so a merged row written with a null pointer is a row the table
    refuses — the population cannot label a row `MERGED` without saying what it
    was merged into. This carries the most recent **active** row, which is a
    resident of the same municipality and therefore satisfies the composite
    reference, and which is in an earlier batch or earlier in the same
    statement: PostgreSQL checks a foreign key at the end of the statement that
    wrote the row, so a reference to a row of the same `INSERT` is satisfied.

    It is `null` only before the first active row exists, which suppresses the
    merged label for those few rows rather than skipping them — the population
    is the one #80 and #81 measured and nothing here re-rolls it.
  */
  let lastActiveId: string | null = null;

  for (let written = 0; written < count; written += BATCH_SIZE) {
    const rows = [];

    for (let n = written; n < Math.min(written + BATCH_SIZE, count); n += 1) {
      const female = random() < 0.5;
      const firstName = pick(
        random,
        female ? FIRST_NAMES_FEMALE : FIRST_NAMES_MALE,
      );
      const middleName = pick(random, MIDDLE_NAMES);
      const lastName = pick(random, LAST_NAMES);
      const suffix = !female && random() < 0.06 ? pick(random, SUFFIXES) : null;
      const dateOfBirth = dayString(oldest + Math.floor(random() * span));
      const mobileNumber =
        random() < 0.55
          ? `09${String(Math.floor(random() * 1_000_000_000)).padStart(9, "0")}`
          : null;
      /*
        §47's archived minority. Small, because it is: the point is that
        `residentLifecycle`'s exclusion has rows to exclude and the
        `(municipality_id, status)` index has two values to discriminate on, not
        that a tenth of a registry is archived.
      */
      const archived = random() < 0.03;
      /*
        §44's merged minority — smaller still, and drawn from what is left after
        the archived, because the two states are exclusive (#91).

        Its job here is the same as the archived rows' and is not interchangeable
        with them: an archived row is soft-deleted, so it is excluded by
        `deleted_at is null` whatever the status says, and a population of only
        those would let a lifecycle predicate that had quietly lost its §44
        clause produce the same counts and the same plans. These rows are the
        ones **only** the status test removes, so they are what makes
        `residents_municipality_id_barangay_id_in_circulation_idx` a partial
        index that excludes something — and what would show #91's exclusion
        coming back out.
      */
      const merged = !archived && mergedRandom() < 0.01 && lastActiveId !== null;
      /*
        Registration and update instants spread over three years, so §52's date
        ranges narrow to something. `updatedAt` is at or after `createdAt`,
        which is the only ordering the columns can actually be in.
      */
      const createdAt = new Date(
        Date.parse(`${SCALE_AS_OF}T00:00:00Z`) -
          Math.floor(random() * 1_095) * 86_400_000,
      );
      const updatedAt = new Date(
        createdAt.getTime() + Math.floor(random() * 200) * 86_400_000,
      );

      /*
        Generated here rather than left to the column's `$defaultFn`, because a
        merged row has to be able to name one: the pointer is a row that
        already exists, so the ids have to be known before the batch is sent.
        The same `uuidV7` the column would have used, so nothing about the rows
        or their ordering changes.
      */
      const id = uuidV7();

      if (!archived && !merged) {
        lastActiveId = id;
      }

      rows.push({
        id,
        municipalityId,
        barangayId: pick(random, barangayIds),
        residentCode: formatResidentCode(n + 1),
        firstName,
        middleName,
        lastName,
        suffix,
        dateOfBirth,
        sex: female ? ("FEMALE" as const) : ("MALE" as const),
        civilStatus: pick(random, CIVIL_STATUSES),
        purokSitio: random() < 0.8 ? pick(random, PUROKS) : null,
        houseNumber: String(1 + Math.floor(random() * 999)),
        street: pick(random, STREETS),
        additionalAddress:
          random() < 0.2 ? pick(random, ADDITIONAL_ADDRESS) : null,
        mobileNumber,
        email: null,
        normalizedName: normalizeResidentName({
          firstName,
          middleName,
          lastName,
          suffix,
        }),
        normalizedPhone: normalizePhone(mobileNumber),
        status: archived
          ? ("ARCHIVED" as const)
          : merged
            ? ("MERGED" as const)
            : ("ACTIVE" as const),
        createdAt,
        updatedAt,
        /*
          Only the archived carry them, and that is the case #91 is about rather
          than an omission: §44's merge leaves the absorbed record whole and
          traceable, so a merged row's `deleted_at` is null and the soft-delete
          exclusion does not touch it (`residentInCirculation`).
        */
        deletedAt: archived ? updatedAt : null,
        deletionReason: archived ? "Moved out of the barangay" : null,
        /*
          §44's survivor, written with the status and never without it (#96).
          Which record it is does not matter to a plan — no query here reads
          this column — but that a merged row *has* one is the table's own rule,
          and a fixture that could not satisfy it would be a fixture that had
          stopped describing the registry.
        */
        mergedIntoId: merged ? lastActiveId : null,
      });
    }

    await db.insert(residents).values(rows);
  }

  /*
    The counter left where the allocator would have left it, so a registration
    after a population takes the next unused code rather than colliding with
    one of these (ADR-0019). `onConflictDoUpdate` because the municipality may
    already have registered somebody.
  */
  await db
    .insert(residentCodeCounters)
    .values({ municipalityId, nextValue: count + 1 })
    .onConflictDoUpdate({
      target: residentCodeCounters.municipalityId,
      set: { nextValue: count + 1 },
    });

  // See the doc comment: without the `ANALYZE` the planner is guessing, and
  // without the `VACUUM` the trigram indexes are not in the plan at all.
  await db.execute(sql`vacuum analyze ${residents}`);
}
