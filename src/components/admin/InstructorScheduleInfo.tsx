import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow, parseISO } from "date-fns";
import { Filter, Search } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { fetchInstructorModuleSchedules } from "@/lib/admin-schedules";
import { isTentativeSchedule } from "@/lib/schedule-status";

type TentativeDetails = {
  name?: string;
  phone?: string;
  description?: string;
  paid_info?: string;
  leadName?: string;
  pickup_location?: string;
};

type ScheduleInfoData = {
  id: number;
  date: string;
  start_time: string;
  end_time: string;
  status: string | null;
  isTentative: boolean | null;
  learner_id: string | null;
  paid_status?: string | null;
  payment_status?: string | null;
  tentative_details?: TentativeDetails | null;
  learner?: {
    id: string;
    name: string | null;
    phone: string | null;
    pick_up_location: string | null;
  } | null;
  Lesson?: { id: number; number: number | null } | null;
  Courses?: { id: string; name: string | null } | null;
};

interface SearchInstructorScheduleInfoProps {
  instructorId: string;
  openFlag: boolean;
  closeAction: () => void;
}

export const SearchInstructorScheduleInfo: React.FC<
  SearchInstructorScheduleInfoProps
> = ({ instructorId, closeAction }) => {
  const navigate = useNavigate();
  const [searchQuery, setSearchQuery] = useState("");

  // Join the learner (plus lesson/course) so funnel direct bookings --
  // isTentative=true with a real learner_id but no tentative_details JSON --
  // render the customer's name/phone/area instead of blank fields. Mirrors the
  // InstructorSchedulePage timetable and the Sales Dashboard, which hold the
  // customer in tentative_details only for sales holds.
  const { data: scheduleData, isLoading } = useQuery({
    queryKey: ["Schedule", instructorId],
    queryFn: async () => {
      // Read path through the edge function: learner and tentative phone
      // numbers arrive masked unless the viewer may see them unmasked.
      const rows = await fetchInstructorModuleSchedules(instructorId);
      return rows as unknown as ScheduleInfoData[];
    },
  });

  const customerName = (schedule: ScheduleInfoData) =>
    schedule.tentative_details?.name || schedule.learner?.name || "";
  const customerPhone = (schedule: ScheduleInfoData) =>
    schedule.tentative_details?.phone || schedule.learner?.phone || "";
  const customerArea = (schedule: ScheduleInfoData) =>
    schedule.tentative_details?.pickup_location ||
    schedule.learner?.pick_up_location ||
    "";
  const paidStatus = (schedule: ScheduleInfoData) =>
    schedule.tentative_details?.paid_info ||
    schedule.paid_status ||
    schedule.payment_status ||
    "";
  const courseLabel = (schedule: ScheduleInfoData) =>
    schedule.tentative_details?.description || schedule.Courses?.name || "";

  // Filter schedules based on search query
  const filteredScheduleData = scheduleData?.filter((schedule) => {
    const q = searchQuery.toLowerCase();
    return (
      customerName(schedule).toLowerCase().includes(q) ||
      courseLabel(schedule).toLowerCase().includes(q) ||
      (schedule.tentative_details?.leadName || "").toLowerCase().includes(q) ||
      paidStatus(schedule).toLowerCase().includes(q) ||
      customerPhone(schedule).includes(searchQuery) ||
      customerArea(schedule).toLowerCase().includes(q) ||
      String(schedule.date || "")
        .slice(0, 10)
        .includes(q)
    );
  });

  const getTimeAgo = (day?: string, start_time?: string) => {
    if (!day || !start_time) return "N/A";
    const combinedDateTimeString = `${String(day).slice(0, 10)}T${start_time}`;
    const parsedDate = parseISO(combinedDateTimeString);
    return formatDistanceToNow(new Date(parsedDate), {
      addSuffix: true,
      addSeconds: true,
    });
  };

  const handleScheduleSelect = () => {
    closeAction();
    navigate(`/admin/instructors/${instructorId}`);
  };

  // render the component
  return (
    <div>
      {/* The ID sent {instructorId} */}
      {/* Card for each tentative schedule */}
      <div className="flex-1 p-6">
        <div className="mb-6">
          <div className="flex gap-4">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" />
              <Input
                placeholder="Search by name, phone, area, course or paid status..."
                className="pl-10"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <Button variant="outline" className="gap-2" disabled={isLoading}>
              <Filter className="h-4 w-4" />
              Filter
            </Button>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6">
        <Card className="col-span-1">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <div>
                <CardTitle>Schedules</CardTitle>
                <CardDescription>
                  {filteredScheduleData?.length || 0} schedules found
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-4">
            {isLoading ? (
              <div className="flex items-center justify-center p-8">
                <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent"></div>
              </div>
            ) : filteredScheduleData?.length === 0 ? (
              <div className="p-8 text-center text-gray-500">
                No schedules found matching your search
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4">
                {filteredScheduleData?.map((schedule) => (
                  <div
                    key={schedule.id}
                    role="button"
                    tabIndex={0}
                    className="cursor-pointer rounded-lg border p-4 transition-colors hover:bg-gray-50"
                    onClick={handleScheduleSelect}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleScheduleSelect();
                      }
                    }}
                  >
                    <div className="flex items-start gap-4">
                      <Avatar className="h-12 w-12">
                        <AvatarFallback className="bg-primary/10 text-primary">
                          {customerName(schedule)}
                        </AvatarFallback>
                      </Avatar>
                      <div className="grid flex-1 grid-cols-1 gap-2 md:grid-cols-3">
                        <div>
                          <h3 className="text-lg font-medium">
                            {customerName(schedule)}
                          </h3>
                          <p className="text-sm text-muted-foreground">
                            {customerArea(schedule) || "No area specified"}
                          </p>
                        </div>
                        <div>
                          <p className="text-sm">
                            <span className="font-medium">Phone:</span>{" "}
                            {schedule.tentative_details?.phone || "N/A"}
                          </p>
                          <p className="text-sm">
                            <span className="font-medium">Lead Name:</span>{" "}
                            {schedule.tentative_details?.leadName || "N/A"}
                          </p>
                          <p className="text-sm">
                            {paidStatus(schedule) || "N/A"}
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="text-sm text-muted-foreground">
                            {courseLabel(schedule) || "N/A"}
                          </p>
                          <p className="text-sm text-muted-foreground">
                            Scheduled{" "}
                            {getTimeAgo(schedule.date, schedule.start_time)}
                          </p>
                        </div>
                        {isTentativeSchedule(schedule) ? (
                          <Badge
                            variant="outline"
                            className="border-orange-200 bg-orange-50 text-orange-700"
                          >
                            Tentative
                          </Badge>
                        ) : (
                          <Badge
                            variant="outline"
                            className="border-blue-200 bg-blue-50 text-blue-700"
                          >
                            Booked
                          </Badge>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
};
