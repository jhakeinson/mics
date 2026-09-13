"use client"

/**
 * shadcn/ui's `chart` recipe, owned source (AGENTS.md), taken from the
 * `radix-nova` registry at `recharts@3.8.0`. Three deviations from the
 * generated file, so a reviewer diffing against the registry finds the reason
 * here rather than in a commit message:
 *
 * 1. **`ChartConfig` is imported rather than declared**, from
 *    `@/lib/charts/chart-config`, and re-exported so the public surface is
 *    unchanged. Its `color` is a branded token reference there, which is what
 *    makes `ChartStyle` below unable to receive a colour — see that module for
 *    the argument. `ChartTooltipContent`'s own `color` prop is narrowed the
 *    same way: it overrides the indicator for every row, so leaving it `string`
 *    would have left the config guarded and a way around it open.
 * 2. **The `dark` theme is gone**, with the `THEMES` map and the `theme`
 *    variant of a config entry. MICS has exactly one theme and
 *    `tests/unit/dark-mode-retired.test.ts` pins it; the generated `THEMES`
 *    trips that assertion, and its `.dark [data-chart=…]` block would be a
 *    second palette behind a selector nothing sets.
 * 3. **`ChartStyle` validates before it interpolates**, and `ChartContainer`
 *    narrows the id it hands over. All three of the things that reach
 *    `dangerouslySetInnerHTML` — the series key, its colour, and the chart id
 *    in the selector — are checked there, because a cast erases the brand that
 *    stopped a colour at the type level (CODING_STANDARDS 2.3).
 *
 * The hex values in the container's class list are selectors, not colours:
 * every one sits inside a `[stroke='…']`, matching a default recharts
 * hard-codes onto its own grid lines, dots and sectors so that `stroke-border`
 * and `fill-muted` can replace it. Naming them is how this component resolves
 * colour through tokens rather than in spite of them, and it is what makes the
 * file exempt from the colour-literal guard (CODING_STANDARDS 6.2). The
 * exemption in `tests/unit/colour-literals.test.ts` is that shape rather than
 * this path: a hex anywhere outside a `[stroke='…']` selector still fails.
 */

import * as React from "react"
import { cn } from "cn"
import * as RechartsPrimitive from "recharts"
import type { TooltipValueType } from "recharts"

import {
  type ChartColorReference,
  type ChartConfig,
  isChartColorReference,
  isChartSeriesKey,
} from "@/lib/charts/chart-config"

const INITIAL_DIMENSION = { width: 320, height: 200 } as const
type TooltipNameType = number | string

export type { ChartConfig }

/**
 * The identifier `ChartStyle` writes into an unquoted attribute selector.
 * `React.useId` produces one of these; a caller-supplied `id` is the reason it
 * is checked rather than trusted.
 */
const CHART_ID = /^chart-[A-Za-z0-9_-]+$/

type ChartContextProps = {
  config: ChartConfig
}

const ChartContext = React.createContext<ChartContextProps | null>(null)

function useChart() {
  const context = React.useContext(ChartContext)

  if (!context) {
    throw new Error("useChart must be used within a <ChartContainer />")
  }

  return context
}

function ChartContainer({
  id,
  className,
  children,
  config,
  initialDimension = INITIAL_DIMENSION,
  ...props
}: React.ComponentProps<"div"> & {
  config: ChartConfig
  children: React.ComponentProps<
    typeof RechartsPrimitive.ResponsiveContainer
  >["children"]
  initialDimension?: {
    width: number
    height: number
  }
}) {
  const uniqueId = React.useId()
  // The generated source strips colons, which is what React 18's `:r0:` needed;
  // React 19.2 mints `_R_0_`. Stripping everything outside the identifier
  // grammar covers both, and two ids that differ at all still differ after it.
  //
  // A caller-supplied `id` is *not* stripped, because stripping it is lossy in
  // two ways that both fail silently: `"!!!"` leaves nothing for `ChartStyle`
  // to match, so the chart quietly loses its whole palette, and `"a.b"` and
  // `"ab"` collapse onto one selector, so two charts overwrite each other's. It
  // is a literal a developer wrote, like a series key, so it is refused the same
  // way rather than repaired.
  const chartId = `chart-${id ?? uniqueId.replace(/[^A-Za-z0-9_-]/g, "")}`

  if (!CHART_ID.test(chartId)) {
    throw new Error(
      `chart: id ${JSON.stringify(id)} is not an identifier, so its palette cannot be scoped to it`
    )
  }

  return (
    <ChartContext.Provider value={{ config }}>
      <div
        data-slot="chart"
        data-chart={chartId}
        className={cn(
          "flex aspect-video justify-center text-xs [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border/50 [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-dot[stroke='#fff']]:stroke-transparent [&_.recharts-layer]:outline-hidden [&_.recharts-polar-grid_[stroke='#ccc']]:stroke-border [&_.recharts-radial-bar-background-sector]:fill-muted [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-muted [&_.recharts-reference-line_[stroke='#ccc']]:stroke-border [&_.recharts-sector]:outline-hidden [&_.recharts-sector[stroke='#fff']]:stroke-transparent [&_.recharts-surface]:outline-hidden",
          className
        )}
        {...props}
      >
        <ChartStyle id={chartId} config={config} />
        <RechartsPrimitive.ResponsiveContainer
          initialDimension={initialDimension}
        >
          {children}
        </RechartsPrimitive.ResponsiveContainer>
      </div>
    </ChartContext.Provider>
  )
}

/**
 * The palette, written into the document as a rule scoped to one chart.
 *
 * This is the `dangerouslySetInnerHTML` the whole guard exists for, so it
 * trusts neither half of what it interpolates. `buildChartConfig` has already
 * refused anything but a token reference and an identifier key, and the types
 * refuse the rest — but a cast reaches here with the brand erased, so the last
 * thing before the stylesheet checks again. A series that fails is dropped
 * rather than emitted: the chart renders in recharts' own colours, without the
 * value in it.
 */
const ChartStyle = ({ id, config }: { id: string; config: ChartConfig }) => {
  if (!CHART_ID.test(id)) {
    return null
  }

  const colorConfig = Object.entries(config).filter(
    ([key, itemConfig]) =>
      // `itemConfig` is typed non-nullable, and a cast is how anything gets
      // here at all — so a forged `{ male: null }` must drop the series, not
      // throw out of the render it was smuggled into.
      isChartSeriesKey(key) &&
      itemConfig != null &&
      isChartColorReference(itemConfig.color)
  )

  if (!colorConfig.length) {
    return null
  }

  return (
    <style
      dangerouslySetInnerHTML={{
        __html: `
[data-chart=${id}] {
${colorConfig
  .map(([key, itemConfig]) => `  --color-${key}: ${itemConfig.color};`)
  .join("\n")}
}
`,
      }}
    />
  )
}

const ChartTooltip = RechartsPrimitive.Tooltip

function ChartTooltipContent({
  active,
  payload,
  className,
  indicator = "dot",
  hideLabel = false,
  hideIndicator = false,
  label,
  labelFormatter,
  labelClassName,
  formatter,
  color,
  nameKey,
  labelKey,
}: React.ComponentProps<typeof RechartsPrimitive.Tooltip> &
  React.ComponentProps<"div"> & {
    // Narrowed for the same reason `ChartConfig.color` is: this one overrides
    // the indicator's colour for every row, and `<ChartTooltipContent
    // color={municipality.primaryColor} />` is a branding value reaching a
    // chart by a route the config never sees (ADR-0025). It intersects with
    // `string` from `ComponentProps<"div">`, which leaves the brand.
    color?: ChartColorReference
    hideLabel?: boolean
    hideIndicator?: boolean
    indicator?: "line" | "dot" | "dashed"
    nameKey?: string
    labelKey?: string
  } & Omit<
    RechartsPrimitive.DefaultTooltipContentProps<
      TooltipValueType,
      TooltipNameType
    >,
    "accessibilityLayer"
  >) {
  const { config } = useChart()

  const tooltipLabel = React.useMemo(() => {
    if (hideLabel || !payload?.length) {
      return null
    }

    const [item] = payload
    const key = `${labelKey ?? item?.dataKey ?? item?.name ?? "value"}`
    const itemConfig = getPayloadConfigFromPayload(config, item, key)
    const value =
      !labelKey && typeof label === "string"
        ? (config[label]?.label ?? label)
        : itemConfig?.label

    if (labelFormatter) {
      return (
        <div className={cn("font-medium", labelClassName)}>
          {labelFormatter(value, payload)}
        </div>
      )
    }

    if (!value) {
      return null
    }

    return <div className={cn("font-medium", labelClassName)}>{value}</div>
  }, [
    label,
    labelFormatter,
    payload,
    hideLabel,
    labelClassName,
    config,
    labelKey,
  ])

  if (!active || !payload?.length) {
    return null
  }

  const nestLabel = payload.length === 1 && indicator !== "dot"

  return (
    <div
      className={cn(
        "grid min-w-32 items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl",
        className
      )}
    >
      {!nestLabel ? tooltipLabel : null}
      <div className="grid gap-1.5">
        {payload
          .filter((item) => item.type !== "none")
          .map((item, index) => {
            const key = `${nameKey ?? item.name ?? item.dataKey ?? "value"}`
            const itemConfig = getPayloadConfigFromPayload(config, item, key)
            const indicatorColor = color ?? item.payload?.fill ?? item.color

            return (
              <div
                key={index}
                className={cn(
                  "flex w-full flex-wrap items-stretch gap-2 [&>svg]:h-2.5 [&>svg]:w-2.5 [&>svg]:text-muted-foreground",
                  indicator === "dot" && "items-center"
                )}
              >
                {formatter && item?.value !== undefined && item.name ? (
                  formatter(item.value, item.name, item, index, item.payload)
                ) : (
                  <>
                    {itemConfig?.icon ? (
                      <itemConfig.icon />
                    ) : (
                      !hideIndicator && (
                        <div
                          className={cn(
                            "shrink-0 rounded-[2px] border-(--color-border) bg-(--color-bg)",
                            {
                              "h-2.5 w-2.5": indicator === "dot",
                              "w-1": indicator === "line",
                              "w-0 border-[1.5px] border-dashed bg-transparent":
                                indicator === "dashed",
                              "my-0.5": nestLabel && indicator === "dashed",
                            }
                          )}
                          style={
                            {
                              "--color-bg": indicatorColor,
                              "--color-border": indicatorColor,
                            } as React.CSSProperties
                          }
                        />
                      )
                    )}
                    <div
                      className={cn(
                        "flex flex-1 justify-between leading-none",
                        nestLabel ? "items-end" : "items-center"
                      )}
                    >
                      <div className="grid gap-1.5">
                        {nestLabel ? tooltipLabel : null}
                        <span className="text-muted-foreground">
                          {itemConfig?.label ?? item.name}
                        </span>
                      </div>
                      {item.value != null && (
                        <span className="font-mono font-medium text-foreground tabular-nums">
                          {typeof item.value === "number"
                            ? item.value.toLocaleString()
                            : String(item.value)}
                        </span>
                      )}
                    </div>
                  </>
                )}
              </div>
            )
          })}
      </div>
    </div>
  )
}

const ChartLegend = RechartsPrimitive.Legend

function ChartLegendContent({
  className,
  hideIcon = false,
  payload,
  verticalAlign = "bottom",
  nameKey,
}: React.ComponentProps<"div"> & {
  hideIcon?: boolean
  nameKey?: string
} & RechartsPrimitive.DefaultLegendContentProps) {
  const { config } = useChart()

  if (!payload?.length) {
    return null
  }

  return (
    <div
      className={cn(
        "flex items-center justify-center gap-4",
        verticalAlign === "top" ? "pb-3" : "pt-3",
        className
      )}
    >
      {payload
        .filter((item) => item.type !== "none")
        .map((item, index) => {
          const key = `${nameKey ?? item.dataKey ?? "value"}`
          const itemConfig = getPayloadConfigFromPayload(config, item, key)

          return (
            <div
              key={index}
              className={cn(
                "flex items-center gap-1.5 [&>svg]:h-3 [&>svg]:w-3 [&>svg]:text-muted-foreground"
              )}
            >
              {itemConfig?.icon && !hideIcon ? (
                <itemConfig.icon />
              ) : (
                <div
                  className="h-2 w-2 shrink-0 rounded-[2px]"
                  style={{
                    backgroundColor: item.color,
                  }}
                />
              )}
              {itemConfig?.label}
            </div>
          )
        })}
    </div>
  )
}

function getPayloadConfigFromPayload(
  config: ChartConfig,
  payload: unknown,
  key: string
) {
  if (typeof payload !== "object" || payload === null) {
    return undefined
  }

  const payloadPayload =
    "payload" in payload &&
    typeof payload.payload === "object" &&
    payload.payload !== null
      ? payload.payload
      : undefined

  let configLabelKey: string = key

  if (
    key in payload &&
    typeof payload[key as keyof typeof payload] === "string"
  ) {
    configLabelKey = payload[key as keyof typeof payload] as string
  } else if (
    payloadPayload &&
    key in payloadPayload &&
    typeof payloadPayload[key as keyof typeof payloadPayload] === "string"
  ) {
    configLabelKey = payloadPayload[
      key as keyof typeof payloadPayload
    ] as string
  }

  return configLabelKey in config ? config[configLabelKey] : config[key]
}

export {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  ChartStyle,
}
