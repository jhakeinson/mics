"use client";

import { useState } from "react";
import { ChevronDownIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const RESIDENTS = [
  { code: "RES-000101", name: "Dela Cruz, Maria", barangay: "Poblacion", status: "Active" },
  { code: "RES-000102", name: "Reyes, Antonio", barangay: "San Isidro", status: "Active" },
  { code: "RES-000103", name: "Bautista, Liwayway", barangay: "Malusak", status: "Archived" },
];

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-medium tracking-wide text-muted-foreground uppercase">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * Every base component from §17.1 on one page.
 *
 * It exists to make the token contract falsifiable: rendered once under the
 * platform theme and once under an overridden one, anything still resolving a
 * literal colour stays the same in both and is obvious by eye.
 */
export function Showcase() {
  const [name, setName] = useState("");

  return (
    <div className="flex flex-col gap-8 rounded-xl border bg-background p-6 text-foreground">
      <Section title="Button">
        <div className="flex flex-wrap items-center gap-2">
          <Button>Save resident</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="outline">Outline</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="link">Link</Button>
          <Button variant="destructive">Archive</Button>
          <Button disabled>Disabled</Button>
        </div>
      </Section>

      <Section title="Badge">
        <div className="flex flex-wrap items-center gap-2">
          <Badge>Active</Badge>
          <Badge variant="secondary">Pending</Badge>
          <Badge variant="outline">Draft</Badge>
          <Badge variant="destructive">Archived</Badge>
        </div>
      </Section>

      <Section title="Alert">
        <Alert>
          <InfoIcon />
          <AlertTitle>Consolidation ran at 06:00</AlertTitle>
          <AlertDescription>All 24 barangays reported.</AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline">
              View
            </Button>
          </AlertAction>
        </Alert>
        <Alert variant="destructive">
          <TriangleAlertIcon />
          <AlertTitle>Two records may be the same resident</AlertTitle>
          <AlertDescription>A duplicate candidate is awaiting review.</AlertDescription>
        </Alert>
      </Section>

      <Section title="Label, Input, Select and Field">
        <FieldSet>
          <FieldLegend variant="label">Resident details</FieldLegend>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="showcase-name">Full name</FieldLabel>
              <Input
                id="showcase-name"
                placeholder="Dela Cruz, Maria"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <FieldDescription>Surname first, as it appears on the record.</FieldDescription>
            </Field>
            <Field data-invalid={name.trim() === "" ? true : undefined}>
              <FieldLabel htmlFor="showcase-code">Resident code</FieldLabel>
              <Input id="showcase-code" aria-invalid={name.trim() === ""} placeholder="RES-000123" />
              <FieldError errors={name.trim() === "" ? [{ message: "Enter a name first." }] : []} />
            </Field>
            <Field>
              <Label htmlFor="showcase-barangay">Barangay</Label>
              <Select>
                <SelectTrigger id="showcase-barangay" className="w-56">
                  <SelectValue placeholder="Select a barangay" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectLabel>Barangays</SelectLabel>
                    <SelectItem value="poblacion">Poblacion</SelectItem>
                    <SelectItem value="san-isidro">San Isidro</SelectItem>
                    <SelectItem value="malusak">Malusak</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          </FieldGroup>
        </FieldSet>
      </Section>

      <Section title="Card">
        <Card className="max-w-md">
          <CardHeader>
            <CardTitle>Barangay Poblacion</CardTitle>
            <CardDescription>1,284 residents on record</CardDescription>
            <CardAction>
              <Badge variant="secondary">Reported</Badge>
            </CardAction>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">
              Last consolidated this morning. No duplicate candidates outstanding.
            </p>
          </CardContent>
          <CardFooter>
            <Button size="sm" variant="outline">
              Open barangay
            </Button>
          </CardFooter>
        </Card>
      </Section>

      <Section title="Tabs and Table">
        <Tabs defaultValue="residents">
          <TabsList>
            <TabsTrigger value="residents">Residents</TabsTrigger>
            <TabsTrigger value="duplicates">Duplicates</TabsTrigger>
          </TabsList>
          <TabsContent value="residents">
            <Table>
              <TableCaption>Residents in Barangay Poblacion.</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Resident code</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Barangay</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {RESIDENTS.map((resident) => (
                  <TableRow key={resident.code}>
                    <TableCell className="font-mono">{resident.code}</TableCell>
                    <TableCell>{resident.name}</TableCell>
                    <TableCell>{resident.barangay}</TableCell>
                    <TableCell>
                      <Badge variant={resident.status === "Active" ? "default" : "secondary"}>
                        {resident.status}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TabsContent>
          <TabsContent value="duplicates">
            <p className="py-4 text-sm text-muted-foreground">No duplicate candidates.</p>
          </TabsContent>
        </Tabs>
      </Section>

      <Section title="Pagination">
        <Pagination>
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious href="#" />
            </PaginationItem>
            <PaginationItem>
              <PaginationLink href="#" isActive>
                1
              </PaginationLink>
            </PaginationItem>
            <PaginationItem>
              <PaginationLink href="#">2</PaginationLink>
            </PaginationItem>
            <PaginationItem>
              <PaginationEllipsis />
            </PaginationItem>
            <PaginationItem>
              <PaginationNext href="#" />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      </Section>

      <Section title="Dialog, Dropdown menu and Toast">
        <div className="flex flex-wrap items-center gap-2">
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="outline">Archive resident</Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Archive this resident?</DialogTitle>
                <DialogDescription>
                  The record is retained and marked archived. Nothing is deleted.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="ghost">Cancel</Button>
                </DialogClose>
                <Button variant="destructive">Archive</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline">
                Actions <ChevronDownIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>Resident</DropdownMenuLabel>
              <DropdownMenuItem>Edit</DropdownMenuItem>
              <DropdownMenuItem>Export</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive">Archive</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            variant="secondary"
            onClick={() => toast.success("Resident saved", { description: "RES-000101 updated." })}
          >
            Show toast
          </Button>
        </div>
      </Section>

      <Separator />

      <Section title="Skeleton">
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-72" />
          <Skeleton className="h-4 w-32" />
        </div>
      </Section>
    </div>
  );
}
