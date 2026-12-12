// Descriptions and photos for buildings on the Caraga State University main campus (Ampayon, Butuan).
// Keys are the exact names used in map.json. To change something, edit it here.
//
// How the information was gathered:
//  - Lines marked (source) come from the university website (carsu.edu.ph), Wikipedia or the
//    Wikimedia Commons category "Caraga State University".
//  - Everything else only restates what the map data says (name, floors). Nothing is invented;
//    where little is known the text says so. Add real details as you collect them.
//
// Photos: only three freely licensed photos of the Ampayon campus exist on Wikimedia Commons.
// They are loaded from Commons and credited on the details screen. For the other buildings the
// app shows an illustration. To add your own photo, put the file in frontend/images/buildings/
// and set  image: "images/buildings/<file>.jpg"  and  imageCredit: { text: "Photo: <your name>" }.

const COMMONS = "https://commons.wikimedia.org/wiki/";
const commonsImage = (file) => `${COMMONS}Special:FilePath/${encodeURIComponent(file)}?width=900`;
const commonsPage = (file) => `${COMMONS}File:${encodeURIComponent(file)}`;

export const CAMPUS_INFO =
	"Main campus of Caraga State University in Ampayon, Butuan City. The campus covers 232 hectares, " +
	"about 32 of them holding academic buildings and support facilities; the rest is used for research, " +
	"production and extension projects.";

export const BUILDING_INFO = {
	"Hinang Hall": {
		description: "Houses the College of Engineering and Geosciences (CEGS). (source: Wikipedia)",
		image: commonsImage("Hinang Hall.jpg"),
		imageCredit: { text: "Photo: Wikimedia Commons", url: commonsPage("Hinang Hall.jpg") }
	},
	"CCIS": {
		description: "Building of the College of Computing and Information Sciences (CCIS). Wikipedia lists the college in Hiraya Hall, shown in the photo. (source: Wikipedia)",
		image: commonsImage("CSU Hiraya Hall.jpg"),
		imageCredit: { text: "Photo of Hiraya Hall: Sebby249294, Wikimedia Commons", url: commonsPage("CSU Hiraya Hall.jpg") }
	},
	"Kinaadman Hall": {
		description: "An academic hall on the main campus. The photo was taken during the Hugyaw 2025 celebration. (source: Wikimedia Commons)",
		image: commonsImage("CSU Kinaadman Hall Hugyaw 2025.jpg"),
		imageCredit: { text: "Photo: Wikimedia Commons", url: commonsPage("CSU Kinaadman Hall Hugyaw 2025.jpg") }
	},
	"Hon. Elisa R. Ochoa Learning Commons": {
		description: "The university library, also called the CSU-HERO Learning Commons. It is named after Elisa Rosales Ochoa, the first congresswoman of the Philippines, whose 1918 bill led to the school that became CSU. It has three floors, discussion rooms for groups and an auditorium. (source: carsu.edu.ph)",
		image: "images/library.svg"
	},
	"CSU Administration Building": {
		description: "Administrative offices of the university. Two floors.",
		image: "images/admin.svg"
	},
	"CSU Old Admin Building": {
		description: "The earlier administration building of the campus.",
		image: "images/admin.svg"
	},
	"President Building": {
		description: "Building for the Office of the University President.",
		image: "images/admin.svg"
	},
	"CEIT-CSU Building": {
		description: "Building of the College of Engineering and Information Technology (CEIT). Seven floors according to the map data.",
		image: "images/engineering.svg"
	},
	"CEIT Student Center & AVR": {
		description: "Student center with an audio-visual room (AVR) for the CEIT community. Two floors.",
		image: "images/student-center.svg"
	},
	"CSU-CED Student Center": {
		description: "Student center for the College of Education (CED). Single floor.",
		image: "images/student-center.svg"
	},
	"Student Center": {
		description: "A student center: a space for student activities and organisations.",
		image: "images/student-center.svg"
	},
	"CSU-College of Education": {
		description: "Building of the College of Education, which prepares future teachers.",
		image: "images/admin.svg"
	},
	"College of Agriculture and Agri-Industries": {
		description: "Home of the College of Agriculture and Agri-Industries. Caraga State University began in 1918 as the Agusan Agriculture High School, so agriculture is part of its roots. Seven floors according to the map data. (source: carsu.edu.ph)",
		image: "images/admin.svg"
	},
	"CAS Building": {
		description: "Academic building labelled CAS on the campus map.",
		image: "images/admin.svg"
	},
	"CSU - GYMNASIUM": {
		description: "The university gymnasium, used for sports and large gatherings.",
		image: "images/gym.svg"
	},
	"Chapel": {
		description: "The campus chapel, a place for prayer and worship.",
		image: "images/admin.svg"
	},
	"Gents Dormitory": {
		description: "Dormitory for male students.",
		image: "images/admin.svg"
	},
	"CSU - CLINIC": {
		description: "The campus clinic for basic health services for students and staff.",
		image: "images/admin.svg"
	},
	"Guard House": {
		description: "Security guard post.",
		image: "images/main-gate.svg"
	},
	"Commission on Higher Education": {
		description: "Office building marked as the Commission on Higher Education (CHED), the national agency that oversees colleges and universities. Three floors.",
		image: "images/admin.svg"
	},
	"Department of Science and Technology": {
		description: "Office building marked as the Department of Science and Technology (DOST). Three floors.",
		image: "images/engineering.svg"
	},
	"DOST Metrology Laboratory": {
		description: "A DOST metrology laboratory. Metrology is the science of measurement, so labs like this calibrate and check measuring instruments. Two floors.",
		image: "images/engineering.svg"
	},
	"Annex Building 1": {
		description: "Annex building that adds extra space to the campus.",
		image: "images/admin.svg"
	},
	"Annex Building 2": {
		description: "Annex building that adds extra space to the campus.",
		image: "images/admin.svg"
	},
	"Food Innovation Center": {
		description: "Facility for food-related innovation and processing work. Four floors according to the map data.",
		image: "images/engineering.svg"
	},
	"Food Technology Building": {
		description: "Building for food technology classes and activities.",
		image: "images/engineering.svg"
	},
	"Dairy Processing": {
		description: "Facility for dairy processing, part of the campus's agricultural production areas.",
		image: "images/engineering.svg"
	},
	"Tissue Culture Lab": {
		description: "Laboratory for plant tissue culture: growing plants from small tissue samples under controlled conditions.",
		image: "images/engineering.svg"
	},
	"New Tissue Culture Lab": {
		description: "A newer plant tissue culture laboratory, next to the original lab.",
		image: "images/engineering.svg"
	},
	"Agro-Workshop": {
		description: "Workshop for hands-on agriculture-related work.",
		image: "images/engineering.svg"
	},
	"Organic Agriculture Building": {
		description: "Building for organic agriculture activities. Single floor.",
		image: "images/engineering.svg"
	},
	"Forestry Department": {
		description: "Forestry department office. The university has a College of Forestry and Environmental Science. Single floor. (source: Times Higher Education profile)",
		image: "images/admin.svg"
	},
	"Batok Hall": {
		description: "A hall on the main campus. No further details have been added yet.",
		image: "images/admin.svg"
	},
	"Diagnostic Building": {
		description: "Building labelled Diagnostic on the campus map. No further details have been added yet.",
		image: "images/admin.svg"
	},
	"Masawa": {
		description: "Building labelled Masawa on the campus map. No further details have been added yet.",
		image: "images/admin.svg"
	}
};
