// Fallback data used only when the backend/OSM data is unavailable.
// NOTE: coordinates are APPROXIMATE placeholders placed around the real campus
// (around 8.9558, 125.5975). Replace them with surveyed positions when available.
//
// Fields: id, name, category, detail (sub-category), description, locationNote
// (where it is), image, latitude, longitude.

export const mockLocations = [
	{
		id: "main-gate",
		name: "Main Gate",
		category: "Other",
		detail: "Campus Entrance",
		description: "Primary entrance to CSU Main Campus.",
		locationNote: "",
		image: "images/main-gate.svg",
		latitude: 8.9593,
		longitude: 125.5966
	},
	{
		id: "library",
		name: "CSU Library",
		category: "Facilities",
		detail: "Academic & Research Support",
		description: "The CSU Library is the campus's primary hub for resources, offering extensive collections, silent study areas, group collaborative spaces, and advanced digital research labs. Its modern architecture provides a state-of-the-art environment for learning.",
		locationNote: "Main Campus Quad, adjacent to the Student Center.",
		image: "images/library.svg",
		latitude: 8.9566,
		longitude: 125.5979
	},
	{
		id: "admin-building",
		name: "Administration Building",
		category: "Offices",
		detail: "University Administration",
		description: "Main administrative offices including the registrar and finance.",
		locationNote: "",
		image: "images/admin.svg",
		latitude: 8.9575,
		longitude: 125.5972
	},
	{
		id: "student-center",
		name: "Student Center",
		category: "Buildings",
		detail: "Student Services",
		description: "Student lounge, clubs, and counseling services.",
		locationNote: "",
		image: "images/student-center.svg",
		latitude: 8.9556,
		longitude: 125.5981
	},
	{
		id: "gymnasium",
		name: "Gymnasium",
		category: "Facilities",
		detail: "Sports & Recreation",
		description: "Indoor sports and recreation facility.",
		locationNote: "",
		image: "images/gym.svg",
		latitude: 8.9548,
		longitude: 125.5978
	},
	{
		id: "college-of-engineering",
		name: "College of Engineering",
		category: "Buildings",
		detail: "Academic",
		description: "Engineering departments and classrooms.",
		locationNote: "",
		image: "images/engineering.svg",
		latitude: 8.9562,
		longitude: 125.5968
	}
];

export const mockCategories = ["All", "Buildings", "Facilities", "Offices", "Other"];
